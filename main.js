/**
 * ReportIt — assemble chosen workspace objects into one uniform report and
 * print it to PDF.
 *
 * The plugin never edits a source object. It reads their titles and `content`
 * (markdown), lays them out as a coherent document — cover, table of contents,
 * one section per object, consistent typography — and prints it. Output is a
 * PDF via `window.print()`. Source notes are read-only.
 *
 * Split:
 *   - PURE FUNCTIONS operate on a plain-object AST and are exported by name so
 *     `self-check.mjs` can run them under plain node with no DOM.
 *   - the DOM LAYER turns the AST into elements with `createElement` /
 *     `textContent` — never a markup string (`self-check` greps for the
 *     markup-assigning properties). Titles and bodies are untrusted text: they
 *     arrive by sync and import.
 *
 * One ES module, no build step, no dependencies, no network.
 */

// I18N (Hive #28): every UI string goes through t(); Polish is in
// locales/pl.json (checked by scripts/plugin-locale-check.mjs). English until
// onload() hands t over to Core's translator, which also follows a language
// change. tr() only marks a module-level label that is passed to t() later.
let t = (key, values) => (values ? key.replace(/\{(\w+)\}/g, (whole, name) => (name in values ? String(values[name]) : whole)) : key);
const tr = (key) => key;

// I18N (Hive #55): text for a count. An `extra` key ("...#few") exists only in
// locale files, so English never shows it; an untranslated one falls back to one/other.
export const pluralText = (t, forms, count, locale, values) => {
  const category = new Intl.PluralRules(locale || "en").select(count);
  const extra = forms.extra?.[category];
  return t(extra && t(extra) !== extra ? extra : category === "one" ? forms.one : forms.other, values);
};
export const SECTIONS = { one: tr("{count} section"), other: tr("{count} sections"), extra: { few: tr("{count} sections#few") } };
const A4_PAGES = {
  one: tr("{count} A4 page · Print at 100% scale, A4, with browser headers and footers off."),
  other: tr("{count} A4 pages · Print at 100% scale, A4, with browser headers and footers off."),
  extra: { few: tr("{count} A4 pages · Print at 100% scale, A4, with browser headers and footers off.#few") },
};

// ------------------------------------------------------------ the markdown AST
//
// Block =
//   | { kind: "heading", level: 1..6, inline: Inline[] }
//   | { kind: "para", inline: Inline[] }
//   | { kind: "list", ordered: boolean, items: ListItem[] }
//   | { kind: "code", text: string, lang?: string }
//   | { kind: "quote", blocks: Block[] }
//   | { kind: "hr" }
//   | { kind: "image", src: string, alt: string }
// ListItem = { inline: Inline[], checked: boolean | null }
// Inline =
//   | { kind: "text" | "strong" | "em" | "code" | "hl", text: string }
//   | { kind: "link", text: string, href: string }

/** `media/<uuid-v4>.<ext>` with an extension we can turn into a data: URI.
 *  Deliberately NOT `svg` — it carries script, and `context.data.media.read`
 *  refuses it too. */
const MEDIA_REF = /^media\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.(png|jpg|jpeg|gif|webp|bmp)$/;

const MIME = {
  png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg",
  gif: "image/gif", webp: "image/webp", bmp: "image/bmp",
};

/** The MIME type for a `media/<uuid>.<ext>` filename. Throws on an unknown
 *  extension: `mediaRefsIn` only ever yields the known set, so anything else
 *  reaching here is a bug, not input to tolerate. */
export function mimeForExt(name) {
  const ext = String(name).toLowerCase().split(".").pop();
  const mime = MIME[ext];
  if (!mime) throw new Error(`no MIME type for extension: ${ext}`);
  return mime;
}

function safeLink(href) {
  if (!/^(?:https?:\/\/|mailto:)[^\s\\<>]+$/iu.test(href)) return false;
  return URL.canParse(href);
}

/** Split inline Markdown into spans. Wikilinks and mid-line images retain
 *  their visible text. Standalone images are handled by renderMarkdown. */
export function parseInline(text) {
  const out = [];
  let rest = String(text ?? "");
  // Order matters: images before links (they share `[...](...)`), code before
  // emphasis (a `*` inside backticks is literal).
  // `guard(m, prev)` gets the match and the char just before it. Underscore
  // emphasis is refused mid-word (`SET_LD_TO_PLANNED` must stay literal);
  // asterisk emphasis has no such restriction, matching CommonMark.
  const wordChar = (c) => /[0-9A-Za-z]/.test(c || "");
  const notIntraword = (m, prev, after) => {
    const delim = m[1];
    if (delim !== "_" && delim !== "__") return true;
    return !wordChar(prev) && !wordChar(after);
  };
  const rules = [
    [/^\\([!-/:-@\[-`{-~])/, (m) => ({ kind: "text", text: m[1] })],
    [/^!\[([^\]]*)\]\([^)]*\)/, (m) => ({ kind: "text", text: m[1] })],
    [/^\[\[([^\]]+)\]\]/, (m) => ({ kind: "text", text: m[1] })],
    [/^\[((?:\\.|\[[^\[\]]*\]|[^\[\]\\])*)\]\(\s*(?:<([^<>\s]*)>|((?:\([^()\s]*\)|[^()\s<>])*))(?:\s+(?:"[^"]*"|'[^']*'))?\s*\)/,
      (m) => {
        const href = m[2] ?? m[3];
        const label = m[1].replace(/\\([!-/:-@\[-`{-~])/g, "$1");
        return safeLink(href) ? { kind: "link", text: label || href, href } : { kind: "text", text: label };
      }],
    [/^`([^`]+)`/, (m) => ({ kind: "code", text: m[1] })],
    [/^==([^=]+)==/, (m) => ({ kind: "hl", text: m[1] })],
    [/^(\*\*|__)(.+?)\1/, (m) => ({ kind: "strong", text: m[2] }), notIntraword],
    [/^(\*|_)(?!\s)(.+?)(?<!\s)\1/, (m) => ({ kind: "em", text: m[2] }), notIntraword],
  ];
  let buffer = "";
  const flush = () => { if (buffer) { out.push({ kind: "text", text: buffer }); buffer = ""; } };
  while (rest) {
    let matched = null;
    const prev = buffer ? buffer[buffer.length - 1] : "";
    const bare = (!prev || /[\s(["'<]/u.test(prev)) && rest.match(/^(?:https?:\/\/|mailto:)[^\s<>"'\[\]\\`]+/iu);
    if (bare) {
      let href = bare[0].replace(/[.,;:!?]+$/u, "");
      let excessClosers = href.split(")").length - href.split("(").length;
      while (href.endsWith(")") && excessClosers > 0) {
        href = href.slice(0, -1).replace(/[.,;:!?]+$/u, "");
        excessClosers -= 1;
      }
      if (safeLink(href)) matched = { node: { kind: "link", text: href, href }, length: href.length };
    }
    for (const [re, make, guard] of rules) {
      if (matched) break;
      const m = rest.match(re);
      if (m && (!guard || guard(m, prev, rest[m[0].length] || ""))) {
        matched = { node: make(m), length: m[0].length };
        break;
      }
    }
    if (matched) {
      flush();
      out.push(matched.node);
      rest = rest.slice(matched.length);
    } else {
      buffer += rest[0];
      rest = rest.slice(1);
    }
  }
  flush();
  return out.length ? out : [{ kind: "text", text: "" }];
}

// A note's `content` is usually plain Markdown, but a note untouched since
// before Core's Markdown editor still holds a Tiptap/ProseMirror
// `{"type":"doc",...}` document (migration 028 converts these, but an
// unmigrated install, or an import, can still carry one). Left as-is, our
// parser dumps the raw JSON as one paragraph. This flattens it to the same
// Markdown text `textFromDocument` in Core produces, so both dialects feed
// one rendering path. Ported from `markdownFromNode` / `markdownInline` in
// src/core/app/CoreOnlyApp.tsx.
const MARK_DELIM = { bold: "**", strong: "**", italic: "*", em: "*", underline: "__", u: "__", strike: "~~", s: "~~", del: "~~", highlight: "==", mark: "==" };
const MARK_ORDER = ["**", "__", "~~", "==", "*"];

function inlineFromNode(node) {
  if (!node || typeof node !== "object") return "";
  if (node.type === "hardBreak") return "  \n";
  if (typeof node.text !== "string") return "";
  const delims = new Set();
  for (const mark of Array.isArray(node.marks) ? node.marks : []) {
    const d = mark && typeof mark === "object" ? MARK_DELIM[mark.type] : undefined;
    if (d) delims.add(d);
  }
  return MARK_ORDER.filter((d) => delims.has(d)).reduce((t, d) => `${d}${t}${d}`, node.text);
}
const inlineChildren = (node) => (Array.isArray(node?.content) ? node.content.map(inlineFromNode).join("") : "");

function nodeToMarkdown(node, listCtx = null, indexInList = 0) {
  if (!node || typeof node !== "object") return "";
  const attrs = node.attrs ?? {};
  switch (node.type) {
    case "text": return inlineFromNode(node);
    case "table": {
      const rows = (node.content ?? []).filter(row => row.type === "tableRow");
      if (!rows.length) return "";
      const lines = rows.map(row => nodeToMarkdown(row));
      lines.splice(1, 0, "| " + (rows[0].content ?? []).map(() => "---").join(" | ") + " |");
      return lines.join("\n");
    }
    case "tableRow":
      return "| " + (node.content ?? []).map(cell => nodeToMarkdown(cell).trim()
        .replace(/\r?\n/g, " ").replace(/\|/g, "\\|")).join(" | ") + " |";
    case "paragraph": {
      const text = inlineChildren(node);
      if (attrs.notibleLayout === "literal") return text.replace(/[!-/:-@\[-`{-~]/gu, "\\$&");
      if (text.startsWith("\u200b\u200b")) return text.slice(2);
      return text === "\u200b" ? "" : text;
    }
    case "heading": return `${"#".repeat(Math.min(6, Math.max(1, Number(attrs.level) || 1)))} ${inlineChildren(node)}`;
    case "codeBlock": {
      const lang = typeof attrs.language === "string" ? attrs.language : "";
      const code = (node.content ?? []).map((c) => (c && typeof c === "object" ? c.text ?? "" : "")).join("");
      return `\`\`\`${lang}\n${code}\n\`\`\``;
    }
    case "image": return `![${typeof attrs.alt === "string" ? attrs.alt : ""}](${typeof attrs.src === "string" ? attrs.src : ""})`;
    case "horizontalRule": return "---";
    case "blockquote": return (node.content ?? []).map((c) => nodeToMarkdown(c)).join("\n").split("\n").map((l) => `> ${l}`).join("\n");
    case "bulletList": return (node.content ?? []).map((c, k) => nodeToMarkdown(c, { ordered: false, start: 1 }, k)).join("\n");
    case "orderedList": { const start = Number(attrs.start) || 1; return (node.content ?? []).map((c, k) => nodeToMarkdown(c, { ordered: true, start }, k)).join("\n"); }
    case "taskList": return (node.content ?? []).map((c) => nodeToMarkdown(c)).join("\n");
    case "listItem": {
      const inner = (node.content ?? []).map((c) => nodeToMarkdown(c)).join(" ").trim();
      return `${listCtx?.ordered ? `${listCtx.start + indexInList}. ` : "- "}${inner}`;
    }
    case "taskItem": {
      const inner = (node.content ?? []).map((c) => nodeToMarkdown(c)).join(" ").trim();
      return `- [${attrs.checked === true ? "x" : " "}] ${inner}`;
    }
    default: return (node.content ?? []).map((c) => nodeToMarkdown(c)).join("\n");
  }
}

/** Tasks and issues as one Markdown table: title, status, priority, due. */
export function taskTableMarkdown(objects, valuesById) {
  const cell = (value) => String(value ?? "").replace(/\|/g, "/").replace(/\s+/g, " ").trim() || "—";
  const nice = (value) => { const text = cell(value); return text === "—" ? text : text.charAt(0).toUpperCase() + text.slice(1).replace(/-/g, " "); };
  const rows = objects.filter(Boolean).map((o) => {
    const v = valuesById.get(o.id) ?? {};
    return `| ${cell(o.title)} | ${nice(v.status)} | ${nice(v.priority)} | ${cell(String(v.due ?? "").slice(0, 10))} |`;
  });
  return [t("| Title | Status | Priority | Due |"), "| --- | --- | --- | --- |", ...rows].join("\n");
}

/**
 * A whiteboard's JSON → a readable outline: each section with the cards inside it, the cards
 * outside any section, tables as tables, then the arrows between them. Before 0.1.16 a whiteboard
 * printed as one paragraph of raw JSON.
 */
export function whiteboardToMarkdown(doc) {
  const nodes = Array.isArray(doc.nodes) ? doc.nodes : [];
  const label = (node) => String(node.text ?? "").replace(/\s+/g, " ").trim()
    || (node.kind === "image" ? t("(picture)") : node.kind === "note" ? t("(linked note)") : node.kind === "table" ? t("(table)") : t("(empty card)"));
  const inside = (outer, node) => node.x >= outer.x && node.y >= outer.y && node.x + node.width <= outer.x + outer.width && node.y + node.height <= outer.y + outer.height;
  const sections = nodes.filter((node) => node.kind === "section");
  const items = nodes.filter((node) => node.kind !== "section");
  // Top to bottom, then left to right: the order a person reads a board in.
  const byPosition = (a, b) => (a.y - b.y) || (a.x - b.x);
  const itemLines = (list) => list.sort(byPosition).flatMap((node) => {
    if (node.kind === "table" && Array.isArray(node.rows) && node.rows.length) {
      const [head, ...body] = node.rows;
      const row = (cells) => `| ${cells.map((cell) => String(cell ?? "").replace(/\|/g, "/")).join(" | ")} |`;
      return ["", row(head), row(head.map(() => "---")), ...body.map(row), ""];
    }
    return [`- ${label(node)}`];
  });
  const lines = [];
  const placed = new Set();
  for (const section of sections.sort(byPosition)) {
    const own = items.filter((node) => !placed.has(node) && inside(section, node));
    own.forEach((node) => placed.add(node));
    lines.push(`### ${label(section)}`, "", ...itemLines(own), "");
  }
  const loose = items.filter((node) => !placed.has(node));
  if (loose.length) lines.push(...(sections.length ? ["### Other cards", ""] : []), ...itemLines(loose), "");
  const names = new Map(nodes.map((node) => [node.id, label(node)]));
  const edges = (Array.isArray(doc.edges) ? doc.edges : []).filter((edge) => names.has(edge.from) && names.has(edge.to));
  if (edges.length) lines.push(t("**Connections**"), "", ...edges.map((edge) => `- ${names.get(edge.from)} → ${names.get(edge.to)}${edge.label ? ` (${edge.label})` : ""}`), "");
  return lines.join("\n").trim() || t("This whiteboard is empty.");
}

/** Tiptap-shaped `{"type":"doc",...}` JSON → Markdown text. Any other string
 *  (already Markdown, or not JSON at all) is returned unchanged. */
export function tiptapToMarkdown(raw) {
  const str = String(raw ?? "");
  if (!str.trimStart().startsWith("{")) return str;
  let doc;
  try { doc = JSON.parse(str); } catch { return str; }
  if (doc && doc.version === 1 && Array.isArray(doc.nodes)) return whiteboardToMarkdown(doc);
  if (!doc || doc.type !== "doc" || !Array.isArray(doc.content)) return str;
  return doc.content.map((node) => nodeToMarkdown(node)).join("\n").trimEnd();
}

/**
 * A note can carry an image in the middle of a line: "step 3 text![](media/…)",
 * typed or pasted after text (older notes and synced ones do). Left in the line,
 * the inline parser reduces it to its (empty) alt text and the screenshot
 * vanishes from the report. Give every such image a line of its own, keeping the
 * text before and after it. Fenced code and quotes (which recurse) are left alone.
 */
const INLINE_MEDIA_IMAGE = /!\[[^\]]*\]\(media\/[^)\s]+(?:\s+"[^"]*")?\)/g;
export function splitInlineImages(lines) {
  const out = [];
  let fence = null;
  for (const line of lines) {
    const marker = line.match(/^\s*(`{3,}|~{3,})/);
    if (marker) { fence = fence === null ? marker[1][0] : fence === marker[1][0] ? null : fence; out.push(line); continue; }
    if (fence !== null || /^\s*>/.test(line) || !line.includes("![")) { out.push(line); continue; }
    let last = 0;
    for (const m of line.matchAll(INLINE_MEDIA_IMAGE)) {
      const before = line.slice(last, m.index);
      if (before.trim()) out.push(before.trimEnd());
      out.push(m[0]);
      last = m.index + m[0].length;
    }
    if (last === 0) out.push(line);
    else if (line.slice(last).trim()) out.push(line.slice(last).trim());
  }
  return out;
}

/** One markdown string → Block[]. Minimal by design: the constructs a note
 *  actually carries, everything else degrading to paragraph text rather than
 *  throwing. */
export function renderMarkdown(md, noteLines = false) {
  const lines = splitInlineImages(String(md ?? "").replace(/\r\n?/g, "\n").split("\n"));
  const blocks = [];
  let i = 0;

  const isBlank = (s) => s.trim() === "";
  const listMatch = (s) => s.match(/^(\s*)([-*+]|\d+\.)\s+(.*)$/);
  // Cells split on unescaped pipes; the outer pipes are optional.
  const cellsOf = (s) => s.trim().replace(/^\|/, "").replace(/(?<!\\)\|$/, "").split(/(?<!\\)\|/).map((c) => c.trim().replace(/\\\|/g, "|"));
  const tableStart = (k) => lines[k].includes("|") && /^\s*\|?\s*:?-{3,}:?\s*(\|\s*:?-{3,}:?\s*)*\|?\s*$/.test(lines[k + 1] ?? "") && (lines[k + 1] ?? "").includes("|");

  while (i < lines.length) {
    let line = lines[i];

    if (isBlank(line)) { i += 1; continue; }

    // fenced code
    const fence = line.match(/^\s*(`{3,}|~{3,})/);
    if (fence) {
      const marker = fence[1][0];
      const body = [];
      i += 1;
      while (i < lines.length && !new RegExp(`^\\s*${marker}{3,}\\s*$`).test(lines[i])) {
        body.push(lines[i]);
        i += 1;
      }
      i += 1; // closing fence (or EOF)
      const lang = line.trim().slice(fence[1].length).trim().split(/\s+/)[0].toLowerCase();
      blocks.push({ kind: "code", text: body.join("\n"), ...(lang ? { lang } : {}) });
      continue;
    }

    // NO-388 COLUMNS: Core's `::: columns` block, one cell per line, instead of raw markers.
    if (/^:::\s+columns\s*$/u.test(line)) {
      const cells = [];
      i += 1;
      while (i < lines.length && lines[i].trim() !== ":::") { if (lines[i].trim()) cells.push(parseInline(lines[i].trim())); i += 1; }
      i += 1;
      if (cells.length) blocks.push({ kind: "columns", cells });
      continue;
    }

    // horizontal rule
    if (/^\s*([-*_])(\s*\1){2,}\s*$/.test(line)) { blocks.push({ kind: "hr" }); i += 1; continue; }

    // heading
    const h = line.match(/^(#{1,6})\s+(.*?)\s*#*\s*$/);
    if (h) { blocks.push({ kind: "heading", level: h[1].length, inline: parseInline(h[2]) }); i += 1; continue; }

    // standalone image
    const img = line.trim().match(/^!\[([^\]]*)\]\(([^)\s]+)(?:\s+"[^"]*")?\)$/);
    if (img) { blocks.push({ kind: "image", src: img[2], alt: img[1] }); i += 1; continue; }

    // blockquote — consume the run, strip one `>` per line, recurse
    if (/^\s*>\s?/.test(line)) {
      const inner = [];
      while (i < lines.length && /^\s*>\s?/.test(lines[i])) {
        inner.push(lines[i].replace(/^\s*>\s?/, ""));
        i += 1;
      }
      blocks.push({ kind: "quote", blocks: renderMarkdown(inner.join("\n"), noteLines) });
      continue;
    }

    // GFM table — a header row, a `| --- |` separator, then body rows
    if (tableStart(i)) {
      const align = cellsOf(lines[i + 1]).map((c) => c.endsWith(":") ? (c.startsWith(":") ? "center" : "right") : "left");
      const head = cellsOf(line);
      i += 2;
      const rows = [];
      while (i < lines.length && !isBlank(lines[i]) && lines[i].includes("|")) {
        const cells = cellsOf(lines[i]);
        rows.push(head.map((_, c) => parseInline(cells[c] ?? "")));
        i += 1;
      }
      blocks.push({ kind: "table", align: head.map((_, c) => align[c] ?? "left"), head: head.map((c) => parseInline(c)), rows });
      continue;
    }

    // list — consume the run; nesting by indent (one level deep is enough for
    // a note; deeper indent items are folded into the nearest list)
    if (listMatch(line)) {
      const first = listMatch(line);
      const ordered = /\d+\./.test(first[2]);
      const items = [];
      while (i < lines.length) {
        const m = listMatch(lines[i]);
        if (!m) {
          // a plain continuation line under the current item
          if (items.length && !isBlank(lines[i]) && /^\s+\S/.test(lines[i])) {
            const cont = parseInline(lines[i].trim());
            items[items.length - 1].inline.push({ kind: "text", text: " " }, ...cont);
            i += 1;
            continue;
          }
          break;
        }
        let content = m[3];
        let checked = null;
        const task = content.match(/^\[([ xX])\]\s+(.*)$/);
        if (task) { checked = task[1].toLowerCase() === "x"; content = task[2]; }
        items.push({ inline: parseInline(content), checked, indent: Math.ceil(m[1].length/2), ordered:/^\d/.test(m[2]), start:parseInt(m[2],10)||1 });
        i += 1;
      }
      blocks.push({ kind: "list", ordered, items, start: ordered ? Number.parseInt(first[2], 10) || 1 : 1 });
      continue;
    }

    // paragraph — gather until a blank line, the start of another block, or a
    // line that is entirely an image (Notible stores `![](media/…)` with no
    // blank line around it, and we want it as its own block, not swallowed
    // into the paragraph and reduced to alt text).
    const standaloneImage = (s) => /^!\[[^\]]*\]\([^)\s]+(?:\s+"[^"]*")?\)$/.test(s.trim());
    const startsBlock = (s) => isBlank(s) || /^(#{1,6}\s|\s*>|\s*(`{3,}|~{3,})|:::\s+columns\s*$)/.test(s) || !!listMatch(s) || /^\s*([-*_])(\s*\1){2,}\s*$/.test(s) || standaloneImage(s);
    const para = [];
    while (i < lines.length && !startsBlock(lines[i]) && !tableStart(i)) {
      const line = lines[i++];
      para.push(line);
      // Core stores adjacent paragraphs one line apart. Keep explicit hard breaks inline.
      if (noteLines && !/(?: {2}|(?<!\\)\\)$/.test(line)) break;
    }
    if (!noteLines) {
      blocks.push({ kind: "para", inline: parseInline(para.map(line => line.trim()).join(" ")) });
      continue;
    }
    const inline = [];
    for (const [index, line] of para.entries()) {
      if (index) inline.push({ kind: "break" });
      inline.push(...parseInline((index + 1 < para.length ? line.replace(/\\$/, "") : line).trim()));
    }
    blocks.push({ kind: "para", inline });
  }

  return blocks;
}

/** Push every heading down by `offset` levels, flattening anything past h6.
 *  One pass, no sequential double-mapping. Report `<h1>` is the report title,
 *  `<h2>` a section title, so note content starts at `<h3>` (offset 2). */
export function normalizeHeadings(blocks, offset = 2) {
  return blocks.map((block) => {
    if (block.kind === "heading") {
      return { ...block, level: Math.min(6, block.level + offset) };
    }
    if (block.kind === "quote") {
      return { ...block, blocks: normalizeHeadings(block.blocks, offset) };
    }
    return block;
  });
}

/** Every distinct embeddable `media/<uuid>.<ext>` reference in the tree.
 *  SVG and non-`media/` srcs are excluded — the DOM layer renders those as a
 *  placeholder, they are never read. */
export function mediaRefsIn(blocks) {
  const seen = new Set();
  const walk = (list) => {
    for (const block of list) {
      if (block.kind === "image" && MEDIA_REF.test(block.src)) seen.add(block.src);
      else if (block.kind === "quote") walk(block.blocks);
      else if (block.kind === "fields") for (const row of block.rows) walk(row.blocks);
    }
  };
  walk(Array.isArray(blocks) ? blocks : []);
  return [...seen];
}

/** Every distinct ```mermaid source in the tree, to draw before layout. */
export function diagramSourcesIn(blocks) {
  const seen = new Set();
  const walk = (list) => {
    for (const block of list) {
      if (block.kind === "code" && block.lang === "mermaid" && block.text.trim()) seen.add(block.text);
      else if (block.kind === "quote") walk(block.blocks);
      else if (block.kind === "fields") for (const row of block.rows) walk(row.blocks);
    }
  };
  walk(Array.isArray(blocks) ? blocks : []);
  return [...seen];
}

/** The table of contents is section titles, in order — no page numbers (the
 *  print engine cannot tell us where pages land). */
export function buildTocModel(sectionTitles) {
  return (Array.isArray(sectionTitles) ? sectionTitles : []).map((title) => String(title ?? t("Untitled")));
}

/** The whole report as a plain object the DOM layer renders. Not a string,
 *  not DOM — serialisable, so the node test can assert on it. */
export function reportModel({ title, description, dateText, sections, footer, coverLogos, continuous }) {
  const list = Array.isArray(sections) ? sections : [];
  const normalized = list.map((s) => ({
    title: String(s.title ?? "").trim() || t("Untitled"),
    ...(s.number != null ? {number:s.number} : {}),
    ...(s.depth ? {depth:s.depth} : {}),
    type: String(s.type ?? ""),
    blocks: Array.isArray(s.blocks) ? s.blocks : [],
    properties: (Array.isArray(s.properties) ? s.properties : [])
      .map((p) => ({ label: String(p?.label ?? "").trim(), value: String(p?.value ?? "").trim() }))
      .filter((p) => p.label && p.value),
  }));
  const f = footer && typeof footer === "object" ? footer : {};
  return {
    ...(continuous === true ? { continuous: true } : {}),
    cover: {
      title: String(title ?? "").trim() || t("Report"),
      dateText: String(dateText ?? ""),
      description: String(description ?? "").trim(),
      logos: (Array.isArray(coverLogos) ? coverLogos : []).slice(0, 2).filter((uri) => /^data:image\/(png|jpeg|webp|gif);base64,/i.test(uri)),
    },
    toc: buildTocModel(normalized.map((s) => s.title)),
    sections: normalized,
    // Optional running footer (repeats on every printed page): a short note
    // ("Confidential") and/or a small logo. `logoUri` must be a data: image —
    // it is read from a local file client-side, never a remote URL.
    footer: {
      note: String(f.note ?? "").trim(),
      logoUri: typeof f.logoUri === "string" && f.logoUri.startsWith("data:image/") ? f.logoUri : "",
      align: f.align === "left" ? "left" : "right",
      pageNumbers: f.pageNumbers === true,
    },
  };
}

// ---------------------------------------------------------------- Markdown export
// NO-397: the same model the PDF prints (profile already applied) as one
// GitHub-flavoured Markdown file that Notible's own import reads back. Pictures
// go to assets/ beside it, so a document with pictures is saved as a .zip.

/** GitHub's heading anchor: lower case, punctuation dropped, spaces to dashes,
 *  a repeat gets -1, -2. One slugger per file, fed every heading in order. */
export function markdownSlugger() {
  const seen = new Map();
  return (text) => {
    const base = String(text ?? "").toLowerCase().trim()
      .replace(/[^\p{L}\p{M}\p{N}\p{Pc} -]/gu, "").replace(/ /g, "-");
    let slug = base;
    while (seen.has(slug)) {
      seen.set(base, seen.get(base) + 1);
      slug = base + "-" + seen.get(base);
    }
    seen.set(slug, 0);
    return slug;
  };
}

/** Text stays as written unless, unescaped, it would read as formatting:
 *  Notible's editor shows Markdown source, so every escape is visible there. */
function mdEscape(value) {
  const text = String(value ?? "");
  const read = parseInline(text);
  if (read.length === 1 && read[0].kind === "text" && read[0].text === text && !/<|\[[^\]]*\]\(/.test(text)) return text;
  return text.replace(/[\\`*_[\]<]/g, "\\$&").replace(/=(?==)/g, "\\=");
}

function mdInline(inline, cell = false) {
  // Escaped text comes back as one span per character: judge the run as a whole.
  const spans = [];
  for (const span of Array.isArray(inline) ? inline : []) {
    const last = spans.at(-1);
    if (span.kind === "text" && last?.kind === "text") last.text += String(span.text ?? "");
    else spans.push({ ...span });
  }
  const out = spans.map((span) => {
    const text = String(span.text ?? "");
    if (span.kind === "break") return "  \n";
    if (span.kind === "strong") return "**" + mdEscape(text) + "**";
    if (span.kind === "em") return "*" + mdEscape(text) + "*";
    if (span.kind === "hl") return "==" + mdEscape(text) + "==";
    if (span.kind === "code") {
      const ticks = "`".repeat(Math.max(0, ...(text.match(/`+/g) ?? []).map((run) => run.length)) + 1);
      const pad = /^`|`$/.test(text) ? " " : "";
      return ticks + pad + text + pad + ticks;
    }
    if (span.kind === "link") {
      const href = /[\s()<>]/.test(span.href) ? "<" + String(span.href).replace(/[<>]/g, encodeURIComponent) + ">" : span.href;
      return "[" + mdEscape(text) + "](" + href + ")";
    }
    return mdEscape(text);
  }).join("");
  return cell ? out.replace(/\|/g, "\\|") : out;
}

/** A paragraph must not start a block it never was (a heading, a list item). */
const mdLine = (text) => text.replace(/^(\s*)(#{1,6}(?=\s)|[-+*](?=\s)|>|~~~|---|:::|```)/, "$1\\$2").replace(/^(\s*\d+)([.)])(?=\s)/, "$1\\$2");

function mdFence(text, lang = "") {
  const ticks = "`".repeat(Math.max(3, ...(String(text).match(/`{3,}/g) ?? []).map((run) => run.length + 1)));
  return ticks + lang + "\n" + String(text ?? "") + "\n" + ticks;
}

export function markdownFromModel(model, dataUris = new Map()) {
  const slug = markdownSlugger();
  const assets = new Map();
  const anchors = [];
  const out = [];
  const heading = (level, text) => {
    const shown = String(text ?? "").replace(/\s+/g, " ").trim();
    const anchor = slug(shown);
    out.push("#".repeat(Math.min(6, Math.max(1, level))) + " " + mdEscape(shown));
    return anchor;
  };
  function blocks(list, base) {
    const parts = [];
    for (const block of Array.isArray(list) ? list : []) {
      if (block.kind === "heading") {
        const level = Math.min(6, base + Math.max(1, (block.level || 3) - 2));
        const text = (block.inline ?? []).map((span) => span.text ?? "").join("");
        slug(text);
        parts.push("#".repeat(level) + " " + mdInline(block.inline));
      } else if (block.kind === "para") parts.push(mdLine(mdInline(block.inline)));
      else if (block.kind === "list") {
        parts.push((block.items ?? []).map((item, i) => {
          const marker = block.ordered ? (Number(block.start) || 1) + i + ". " : "- ";
          const box = item.checked === true ? "[x] " : item.checked === false ? "[ ] " : "";
          return marker + box + mdInline(item.inline);
        }).join("\n"));
      } else if (block.kind === "code") parts.push(mdFence(block.text, block.lang ?? ""));
      else if (block.kind === "quote") parts.push(blocks(block.blocks, base).join("\n\n").split("\n").map((line) => line ? "> " + line : ">").join("\n"));
      else if (block.kind === "reference") parts.push(t("see") + " [" + mdEscape(block.label) + "](#" + "\u0000ref" + block.target + "\u0000)");
      else if (block.kind === "fields") {
        for (const row of block.rows ?? []) {
          const inner = blocks(row.blocks, base);
          if (inner.length === 1 && row.blocks[0]?.kind === "para") parts.push("**" + mdEscape(row.label) + ":** " + inner[0]);
          else parts.push("**" + mdEscape(row.label) + ":**", ...inner);
        }
      } else if (block.kind === "table") {
        const width = Math.max(block.head?.length ?? 0, ...(block.rows ?? []).map((r) => r.length));
        if (!width) continue;
        const cells = (row) => "| " + Array.from({ length: width }, (_, c) => mdInline(row?.[c], true) || " ").join(" | ") + " |";
        const rule = "| " + Array.from({ length: width }, (_, c) => ({ center: ":---:", right: "---:" })[block.align?.[c]] ?? "---").join(" | ") + " |";
        parts.push([cells(block.head), rule, ...(block.rows ?? []).map(cells)].join("\n"));
      } else if (block.kind === "columns") for (const cell of block.cells ?? []) parts.push(mdLine(mdInline(cell)));
      else if (block.kind === "hr") parts.push("---");
      else if (block.kind === "image") {
        const src = String(block.src ?? ""), uri = dataUris?.get?.(src);
        const alt = mdEscape(block.alt ?? "");
        if (uri && MEDIA_REF.test(src)) {
          const path = "assets/" + src.slice(6);
          assets.set(path, uri);
          parts.push("![" + alt + "](" + path + ")");
        } else if (/^https?:\/\//i.test(src)) parts.push("![" + alt + "](<" + src.replace(/[<>]/g, encodeURIComponent) + ">)");
        else parts.push("*" + mdEscape(t("[image unavailable: {name}]", { name: block.alt || t("unnamed") })) + "*");
      }
    }
    return parts;
  }
  const cover = model.cover ?? {};
  heading(1, cover.title || t("Report"));
  const order = model.parts ?? (model.coverEnabled === false ? ["contents", "body"] : ["cover", "contents", "body"]);
  const sections = model.sections ?? [];
  const targets = model.targets ?? sections.map((_, i) => i);
  for (const part of order) {
    if (part === "cover") {
      const lines = [cover.description, cover.dateText].map((v) => String(v ?? "").trim()).filter(Boolean);
      if (lines.length) out.push(lines.map((line) => "> " + mdEscape(line)).join("\n>\n"));
    } else if (part === "contents" && targets.length) {
      heading(2, t("Contents"));
      out.push(() => targets.map((i) => {
        const section = sections[i] ?? model.history;
        const depth = Math.max(0, (section?.depth || 1) - 1);
        return "  ".repeat(depth) + "- [" + mdEscape(section?.title) + "](#" + (anchors[i] ?? "") + ")";
      }).join("\n"));
    } else if (part === "history" && model.history) {
      anchors[sections.length] = heading(2, model.history.title);
      out.push(...blocks(model.history.blocks, 2));
    } else if (part === "body") {
      sections.forEach((section, i) => {
        const level = Math.min(6, 1 + (section.depth || 1));
        anchors[i] = heading(level, section.title);
        const meta = [section.type ? "*" + mdEscape(section.type) + "*" : "",
          ...(section.properties ?? []).map((p) => "**" + mdEscape(p.label) + ":** " + mdEscape(p.value))].filter(Boolean);
        if (meta.length) out.push(meta.join(" · "));
        out.push(...blocks(section.blocks, level));
      });
    }
  }
  const markdown = out.map((part) => typeof part === "function" ? part() : part).join("\n\n")
    .replace(/\u0000ref(\d+)\u0000/g, (_, i) => anchors[i] ?? "") + "\n";
  return { markdown, assets: [...assets].map(([path, uri]) => ({ path, uri })) };
}

const CRC_TABLE = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});

/** A .zip with stored (uncompressed) entries: enough for one Markdown file
 *  and its pictures, which are compressed already. */
export function zipFiles(files) {
  const enc = new TextEncoder(), chunks = [], central = [];
  let offset = 0;
  const u16 = (v) => [v & 255, (v >>> 8) & 255];
  const u32 = (v) => [v & 255, (v >>> 8) & 255, (v >>> 16) & 255, (v >>> 24) & 255];
  for (const { path, bytes } of files) {
    const name = enc.encode(path);
    let crc = 0xffffffff;
    for (const b of bytes) crc = CRC_TABLE[(crc ^ b) & 255] ^ (crc >>> 8);
    crc = (crc ^ 0xffffffff) >>> 0;
    const common = [...u16(20), ...u16(0x800), ...u16(0), ...u16(0), ...u16(0x21), ...u32(crc), ...u32(bytes.length), ...u32(bytes.length), ...u16(name.length), ...u16(0)];
    const local = Uint8Array.from([...u32(0x04034b50), ...common]);
    chunks.push(local, name, bytes);
    central.push(Uint8Array.from([...u32(0x02014b50), ...u16(20), ...common, ...u16(0), ...u16(0), ...u16(0), ...u32(0), ...u32(offset)]), name);
    offset += local.length + name.length + bytes.length;
  }
  const size = central.reduce((n, c) => n + c.length, 0);
  const end = Uint8Array.from([...u32(0x06054b50), ...u16(0), ...u16(0), ...u16(files.length), ...u16(files.length), ...u32(size), ...u32(offset), ...u16(0)]);
  const all = new Uint8Array(offset + size + end.length);
  let at = 0;
  for (const part of [...chunks, ...central, end]) { all.set(part, at); at += part.length; }
  return all;
}

const bytesFromDataUri = (uri) => Uint8Array.from(atob(String(uri).split(",")[1] ?? ""), (c) => c.charCodeAt(0));
function base64FromBytes(bytes) {
  let s = "";
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
}

/** One file to save: plain .md, or .zip with assets/ when pictures came along. */
// WordprocessingML package. Relationships and media belong only to this export.
export async function wordExportFile(model, uris = new Map()) {
  const files = [], encoder = new TextEncoder();
  const xml = (path, data) => files.push({path, bytes:encoder.encode('<?xml version="1.0" encoding="UTF-8"?>'+data)});
  const escape = value => String(value ?? "").toWellFormed().replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\ufffe\uffff]/g,"")
    .replaceAll("&","&amp;").replaceAll("<","&lt;").replaceAll(">","&gt;").replaceAll('"',"&quot;");
  const ns = "http://schemas.openxmlformats.org/";
  const rel = ns+"officeDocument/2006/relationships";
  const attrs = ' xmlns:w="'+ns+'wordprocessingml/2006/main" xmlns:r="'+rel+'"';
  const relationships = body => '<Relationships xmlns="'+ns+'package/2006/relationships">'+body+'</Relationships>';
  const links = [];
  function link(type,target,external=false) {
    const id = "rId"+(links.length+1);
    links.push('<Relationship Id="'+id+'" Type="'+rel+'/'+type+'" Target="'+escape(target)+'"'+(external?' TargetMode="External"':'')+'/>');
    return id;
  }
  const parts = {document:"document.main",styles:"styles",settings:"settings",footer:"footer",numbering:"numbering"};
  xml("[Content_Types].xml",'<Types xmlns="'+ns+'package/2006/content-types">'+
    '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>'+
    '<Default Extension="png" ContentType="image/png"/>'+
    Object.entries(parts).map(([name,type])=>'<Override PartName="/word/'+name+'.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.'+type+'+xml"/>').join("")+'</Types>');
  link("officeDocument","word/document.xml");
  xml("_rels/.rels",relationships(links.pop()));
  for(const name of ["styles","settings","numbering"]) link(name,name+".xml");
  const footer = link("footer","footer.xml");
  xml("word/settings.xml",'<w:settings'+attrs+'><w:updateFields w:val="true"/>'+
    // Without it Word opens the file in Compatibility Mode (Word 2007).
    '<w:compat><w:compatSetting w:name="compatibilityMode" w:uri="http://schemas.microsoft.com/office/word" w:val="15"/></w:compat></w:settings>');
  xml("word/footer.xml",'<w:ftr'+attrs+'><w:p><w:pPr><w:jc w:val="right"/></w:pPr><w:fldSimple w:instr="PAGE"/></w:p></w:ftr>');

  function style(id,size,props="",format="",name=id) {
    return '<w:style w:type="paragraph" w:styleId="'+id+'"><w:name w:val="'+name+'"/>'+
      (id==="Normal"?"":'<w:basedOn w:val="Normal"/>')+'<w:qFormat/><w:pPr>'+props+
      '</w:pPr><w:rPr>'+format+'<w:sz w:val="'+size+'"/></w:rPr></w:style>';
  }
  const mono = '<w:rFonts w:ascii="Consolas" w:hAnsi="Consolas"/>';
  const headings = Array.from({length:9},(_,i)=>style("Heading"+(i+1),Math.max(22,36-i*4),
    '<w:keepNext/><w:spacing w:before="240"/><w:outlineLvl w:val="'+i+'"/>','<w:b/>',"heading "+(i+1)));
  // A note's own headings look like headings but stay out of the outline, so
  // Word's contents lists the chapters the PDF contents lists.
  const noteHeadings = Array.from({length:9},(_,i)=>style("NoteHeading"+(i+1),Math.max(22,36-i*4),
    '<w:keepNext/><w:spacing w:before="240"/><w:outlineLvl w:val="9"/>','<w:b/>',"Note heading "+(i+1)));
  xml("word/styles.xml",'<w:styles'+attrs+'>'+style("Normal",22,'<w:spacing w:after="120"/>')+
    style("Title",52,"","<w:b/>")+style("Quote",22,'<w:ind w:left="540"/>','<w:i/>')+
    style("Source",18,'<w:shd w:fill="EEF1F4"/><w:spacing w:after="0"/>',mono)+
    style("Metadata",18)+style("Caption",18,"","<w:b/>")+headings.join("")+noteHeadings.join("")+
    '<w:style w:type="character" w:styleId="InlineCode"><w:name w:val="Inline Code"/><w:rPr>'+mono+'</w:rPr></w:style></w:styles>');
  const run = (text,format="") => '<w:r>'+(format?'<w:rPr>'+format+'</w:rPr>':'')+
    '<w:t xml:space="preserve">'+escape(text).replace(/\r?\n/g,'</w:t><w:br/><w:t xml:space="preserve">')+'</w:t></w:r>';
  const para = (body,id="Normal",props="") => '<w:p><w:pPr><w:pStyle w:val="'+id+'"/>'+props+'</w:pPr>'+body+'</w:p>';
  const marks = {strong:"<w:b/>",em:"<w:i/>",hl:'<w:highlight w:val="yellow"/>',code:'<w:rStyle w:val="InlineCode"/>'};
  const inline = spans => (spans??[]).map(s=>{
    if(s.kind==="break") return "<w:r><w:br/></w:r>";
    if(s.kind==="link" && /^(https?:\/\/|mailto:)/i.test(s.href))
      return '<w:hyperlink r:id="'+link("hyperlink",s.href,true)+'">'+run(s.text,'<w:u w:val="single"/>')+'</w:hyperlink>';
    return run(s.text,marks[s.kind]);
  }).join("");
  function table(rows,header=false) {
    const count=Math.max(0,...rows.map(row=>row.length));
    if(!count) return "";
    const width=Math.floor(9800/count);
    return '<w:tbl><w:tblPr><w:tblW w:w="9800" w:type="dxa"/></w:tblPr><w:tblGrid>'+
      ('<w:gridCol w:w="'+width+'"/>').repeat(count)+'</w:tblGrid>'+rows.map((row,i)=>
        '<w:tr>'+Array.from({length:count},(_,j)=>'<w:tc><w:tcPr><w:tcW w:w="'+width+'" w:type="dxa"/>'+
          (i%2===0?'<w:shd w:fill="EEF1F4"/>':'')+'</w:tcPr>'+para(row[j]??"",header&&!i?"Caption":"Metadata")+'</w:tc>').join("")+'</w:tr>').join("")+'</w:tbl>';
  }

  let pictures=0;
  async function picture(uri,alt,diagram) {
    if(!/^data:image\//i.test(uri)) return "";
    let width=1,height=1,folded=false;
    if(typeof Image!=="undefined"){
      const image=new Image();
      image.src=uri;
      await image.decode();
      width=image.naturalWidth;
      height=image.naturalHeight;
      // Reuse the PDF renderer's measured viewBox and safe chain break.
      const cut=Number(diagram?.dataset.cut);
      if(diagram?.dataset.height) {
        width=parseFloat(diagram.style.width);
        height=Number(diagram.dataset.height);
      }
      const fold=cut>0 && cut<height;
      const fullWidth=width, fullHeight=height;
      if(fold) {
        folded=true;
        width=2*width+32;
        height=Math.max(cut,fullHeight-cut);
      }
      const scale=Math.min(2400/width,3400/height,diagram?4:1);
      const canvas=document.createElement("canvas");
      canvas.width=Math.max(1,Math.round(width*scale));
      canvas.height=Math.max(1,Math.round(height*scale));
      const ctx=canvas.getContext("2d");
      if(fold) {
        // Clip the whole SVG. Source rectangles on percentage-sized SVGs
        // use a different viewport in WebView2 and can crop out every label.
        ctx.scale(scale,scale);
        for(const [x,y,h] of [[0,0,cut],[fullWidth+32,cut,fullHeight-cut]]){
          ctx.save();
          ctx.beginPath();
          ctx.rect(x,0,fullWidth,h);
          ctx.clip();
          ctx.drawImage(image,x,-y,fullWidth,fullHeight);
          ctx.restore();
        }
      } else ctx.drawImage(image,0,0,canvas.width,canvas.height);
      uri=canvas.toDataURL();
    }
    const id=++pictures, path="media/image"+id+".png";
    files.push({path:"word/"+path,bytes:bytesFromDataUri(uri)});
    const scale=Math.min(6200000/width,(folded?6800000:8600000)/height);
    const size=' cx="'+Math.round(width*scale)+'" cy="'+Math.round(height*scale)+'"';
    const drawing=ns+"drawingml/2006/";
    return para('<w:r><w:drawing><wp:inline xmlns:wp="'+drawing+'wordprocessingDrawing" xmlns:a="'+drawing+'main" xmlns:pic="'+drawing+'picture">'+
      '<wp:extent'+size+'/><wp:docPr id="'+id+'" name="Picture '+id+'" descr="'+escape(alt)+'"/>'+
      '<a:graphic><a:graphicData uri="'+drawing+'picture"><pic:pic><pic:nvPicPr><pic:cNvPr id="'+id+'" name="Picture"/><pic:cNvPicPr/></pic:nvPicPr>'+
      '<pic:blipFill><a:blip r:embed="'+link("image",path)+'"/><a:stretch><a:fillRect/></a:stretch></pic:blipFill>'+
      '<pic:spPr><a:xfrm><a:off x="0" y="0"/><a:ext'+size+'/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></pic:spPr>'+
      '</pic:pic></a:graphicData></a:graphic></wp:inline></w:drawing></w:r>');
  }

  const abstract=[],numbers=[];
  function numbering(ordered,start,level) {
    const id=numbers.length+1;
    abstract.push('<w:abstractNum w:abstractNumId="'+id+'"><w:lvl w:ilvl="0"><w:start w:val="'+start+'"/>'+
      '<w:numFmt w:val="'+(ordered?"decimal":"bullet")+'"/><w:lvlText w:val="'+(ordered?"%1.":"•")+'"/>'+
      '<w:pPr><w:ind w:left="'+(level+1)*480+'" w:hanging="360"/></w:pPr></w:lvl></w:abstractNum>');
    numbers.push('<w:num w:numId="'+id+'"><w:abstractNumId w:val="'+id+'"/></w:num>');
    return id;
  }
  async function blocks(list,depth,base="Normal") {
    let out="";
    for(const b of list??[]){
      if(b.kind==="para") out+=para(inline(b.inline),base);
      if(b.kind==="heading") out+=para(inline(b.inline),"NoteHeading"+Math.min(9,depth+Math.max(1,b.level-2)));
      if(b.kind==="quote") out+=await blocks(b.blocks,depth,"Quote");
      if(b.kind==="reference") out+=para(run(t("see")+" "+b.label));
      if(b.kind==="hr") out+=para(run("————————"));
      if(b.kind==="fields") for(const row of b.rows) out+=para(run(row.label),"Caption")+await blocks(row.blocks,depth,base);
      if(b.kind==="columns") out+=table([b.cells.map(inline)]);
      if(b.kind==="table") out+=table([b.head??[],...b.rows].map(row=>row.map(inline)),true);
      if(b.kind==="list"){
        const levels=[];
        for(const item of b.items){
          const level=Math.min(8,item.indent??0), ordered=item.ordered??b.ordered;
          levels.length=level+1;
          if(levels[level]?.ordered!==ordered)
            levels[level]={ordered,id:numbering(ordered,item.start||b.start||1,level)};
          const task=item.checked!=null;
          const prefix=task?run(item.checked?"☑ ":"☐ "):"";
          out+=para(prefix+inline(item.inline),base,task?'<w:ind w:left="'+(level+1)*480+'"/>':
            '<w:numPr><w:ilvl w:val="0"/><w:numId w:val="'+levels[level].id+'"/></w:numPr>');
        }
      }
      if(b.kind==="image") out+=await picture(uris.get(b.src),b.alt)||para(run(b.alt));
      if(b.kind==="code"){
        const svg=b.lang==="mermaid" && uris.get(DIAGRAM_KEY+b.text);
        if(svg) {
          const diagram=renderBlocks([b],uris).querySelector("img");
          out+=await picture(diagram.src,"Mermaid",diagram);
        }
        else {
          if(b.lang) out+=para(run(b.lang),"Caption");
          for(const line of b.text.split("\n")) out+=para(run(line),"Source");
        }
      }
    }
    return out;
  }
  const cover=model.cover??{}, sections=model.sections??[];
  const pageBreak=para('<w:r><w:br w:type="page"/></w:r>');
  let body="";
  for(const part of model.parts??(model.coverEnabled===false?["contents","body"]:["cover","contents","body"])){
    if(part==="cover"){
      body+=para(run(cover.title||t("Report")),"Title");
      for(const line of [cover.description,cover.dateText]) if(line) body+=para(run(line));
      body+=pageBreak;
    }
    if(part==="contents" && sections.length){
      body+=para(run(t("Contents")),"Title")+para('<w:r><w:fldChar w:fldCharType="begin" w:dirty="true"/></w:r>'+
        '<w:r><w:instrText xml:space="preserve"> TOC \\o "1-9" \\h \\z \\u </w:instrText></w:r><w:r><w:fldChar w:fldCharType="separate"/></w:r>');
      for(const index of model.targets??sections.keys()) body+=para(run((sections[index]??model.history)?.title));
      body+=para('<w:r><w:fldChar w:fldCharType="end"/></w:r>')+pageBreak;
    }
    if(part==="history" && model.history) body+=para(run(model.history.title),"Heading1")+await blocks(model.history.blocks,1);
    if(part==="body") for(const section of sections){
      const depth=Math.min(9,section.depth||1);
      body+=para(run(section.title),"Heading"+depth);
      if(section.type) body+=para(run(section.type),"Metadata");
      body+=table((section.properties??[]).map(p=>[run(p.label),run(p.value)]));
      body+=await blocks(section.blocks,depth);
    }
  }
  xml("word/numbering.xml",'<w:numbering'+attrs+'>'+abstract.join("")+numbers.join("")+'</w:numbering>');
  xml("word/document.xml",'<w:document'+attrs+'><w:body>'+body+'<w:sectPr><w:footerReference w:type="default" r:id="'+footer+'"/>'+
    '<w:pgSz w:w="11906" w:h="16838"/><w:pgMar w:top="1020" w:right="1020" w:bottom="1587" w:left="1020" w:header="567" w:footer="567" w:gutter="0"/></w:sectPr></w:body></w:document>');
  xml("word/_rels/document.xml.rels",relationships(links.join("")));
  const name=(String(cover.title??"").replace(/[\\/:*?"<>|\u0000-\u001f]/g,"_").trim()||t("Report")).slice(0,120);
  return {filename:name+".docx",mime:"application/vnd.openxmlformats-officedocument.wordprocessingml.document",base64:base64FromBytes(zipFiles(files))};
}

export function markdownExportFile(model, dataUris, baseName) {
  const { markdown, assets } = markdownFromModel(model, dataUris);
  const name = (String(baseName ?? "").replace(/[\\/:*?"<>|\u0000-\u001f]/g, "_").trim() || t("Report")).slice(0, 120);
  const text = new TextEncoder().encode(markdown);
  if (!assets.length) return { filename: name + ".md", mime: "text/markdown", base64: base64FromBytes(text), markdown };
  const zip = zipFiles([{ path: name + ".md", bytes: text }, ...assets.map((a) => ({ path: a.path, bytes: bytesFromDataUri(a.uri) }))]);
  return { filename: name + ".zip", mime: "application/zip", base64: base64FromBytes(zip), markdown };
}

// ---------------------------------------------------------------- the DOM layer


function el(tag, props = {}, kids = []) {
  const node = Object.assign(document.createElement(tag), props);
  for (const kid of kids) node.append(kid);
  return node;
}

function textNode(value) {
  return document.createTextNode(String(value ?? ""));
}

function renderInline(inline) {
  const frag = document.createDocumentFragment();
  for (const span of Array.isArray(inline) ? inline : []) {
    if (span.kind === "break") { frag.append(document.createElement("br")); continue; }
    if (span.kind === "text") { frag.append(textNode(span.text)); continue; }
    if (span.kind === "link") {
      frag.append(el("a", { className: "rp-link", href: span.href, textContent: span.text, target: "_blank", rel: "noopener noreferrer" }));
      continue;
    }
    const tag = span.kind === "strong" ? "strong" : span.kind === "em" ? "em" : span.kind === "code" ? "code" : "mark";
    const node = document.createElement(tag);
    if (span.kind === "hl") node.className = "rp-hl";
    node.textContent = String(span.text ?? "");
    frag.append(node);
  }
  return frag;
}

export async function activatePreviewLink(event, preview, ui) {
  const link = event.target?.closest?.("a");
  if (!link || !preview.contains(link)) return;
  event.preventDefault();
  if (event.type === "auxclick" && event.button !== 1) return;

  const href = link.getAttribute("href");
  if (link.classList.contains("rp-link") && typeof href === "string" && safeLink(href)) {
    try {
      await ui.openExternalUrl(href);
    } catch {
      ui.notice(t("Could not open the link."));
    }
  } else if ((link.classList.contains("rp-toc-entry") || link.classList.contains("rp-reference")) && /^#rp-section-\d+$/u.test(href ?? "")) {
    preview.querySelector(href)?.scrollIntoView({ block: "start" });
  }
}

/**
 * `blocks` → a DocumentFragment. `dataUris` maps a `media/<uuid>.<ext>` ref to
 * a `data:` URL; a ref with no entry (missing, read refused), an SVG ref, or a
 * non-`media/` src all render as a small placeholder line rather than a broken
 * `<img>`.
 */
function renderBlocks(blocks, dataUris) {
  const frag = document.createDocumentFragment();
  for (const block of Array.isArray(blocks) ? blocks : []) {
    if (block.kind === "heading") {
      const h = document.createElement(`h${Math.min(6, Math.max(1, block.level || 3))}`);
      h.append(renderInline(block.inline));
      frag.append(h);
    } else if (block.kind === "para") {
      const p = document.createElement("p");
      p.append(renderInline(block.inline));
      frag.append(p);
    } else if (block.kind === "list") {
      const listEl = document.createElement(block.ordered ? "ol" : "ul");
      // A list split by a screenshot continues its numbering instead of restarting at 1.
      if (block.ordered && block.start > 1) listEl.start = block.start;
      for (const item of block.items ?? []) {
        const li = document.createElement("li");
        if (item.checked !== null && item.checked !== undefined) {
          li.className = "rp-task";
          const box = el("span", { className: "rp-check" });
          box.dataset.on = item.checked ? "yes" : "no";
          box.setAttribute("aria-hidden", "true");
          li.append(box);
        }
        li.append(renderInline(item.inline));
        listEl.append(li);
      }
      frag.append(listEl);
    } else if (block.kind === "code" && dataUris?.get?.(DIAGRAM_KEY + block.text)) {
      // Drawn by Core before layout (see drawDiagrams). As an <img>, never
      // parsed into the page: nothing inside the SVG can run.
      const svg = dataUris.get(DIAGRAM_KEY + block.text);
      const img = el("img", { className: "rp-diagram", alt: t("Diagram") });
      const view = svg.match(/viewBox="[-\d.]+ [-\d.]+ ([\d.]+) ([\d.]+)"/);
      if (view && +view[1]>0 && +view[2]>0 && Number.isFinite(+view[2])) {
        img.style.width = view[1]+"px";
        img.dataset.height = view[2];
        // For a single vertical chain, leave a short outgoing stub at the
        // column break, above the edge labels. Leave branching or unfamiliar SVGs untouched.
        if (+view[2] > 1100 && +view[1] < 460) {
          const root = new DOMParser().parseFromString(svg,"image/svg+xml").documentElement;
          const nodes = [...root.querySelectorAll("g.node")].map(n=>{
            const xy = n.getAttribute("transform")?.match(/^translate\(([-.\d]+)[, ]+([-.\d]+)\)$/);
            const rect = n.querySelector("rect.label-container");
            if (xy && rect) return { x:+xy[1],y:+xy[2],height:+rect.getAttribute("height") };
          });
          if (nodes.length>=4 && nodes.every(n=>n?.height>0 && n.x===nodes[0].x)) {
            nodes.sort((a,b)=>a.y-b.y);
            const mid = Math.ceil(nodes.length/2);
            const bottom = nodes[mid-1].y+nodes[mid-1].height/2;
            const top = nodes[mid].y-nodes[mid].height/2;
            if (top-bottom>=12) img.dataset.cut = (bottom+Math.min(8,(top-bottom)/4)) - Number(root.getAttribute("viewBox").split(/\s+/)[1]);
          }
        }
        img.dataset.font = svg.match(/font-size:\s*([\d.]+)px/)?.[1] || "16";
      }
      img.src = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
      frag.append(img);
    } else if (block.kind === "code") {
      const pre = document.createElement("pre");
      pre.textContent = String(block.text ?? "");
      frag.append(pre);
    } else if (block.kind === "quote") {
      const bq = document.createElement("blockquote");
      bq.append(renderBlocks(block.blocks, dataUris));
      frag.append(bq);
    } else if (block.kind === "reference") {
      frag.append(el("a", { className: "rp-reference", href: "#rp-section-" + block.target, textContent: t("see") + " " + block.label }));
    } else if (block.kind === "fields") {
      const body = el("tbody");
      for (const row of block.rows) {
        const parts = [...renderBlocks(row.blocks, dataUris).children];
        for (const [i, part] of parts.entries()) {
          const label = el("td", { textContent: i ? "" : row.label });
          label.style.width = block.width + "%";
          body.append(el("tr", {}, [label, el("td", {}, [part])]));
        }
      }
      frag.append(el("table", { className: "rp-table rp-fields" }, [el("thead"), body]));
    } else if (block.kind === "table") {
      const row = (cells, tag) => el("tr", {}, cells.map((inline, c) => {
        const cell = el(tag, {}, [renderInline(inline)]);
        // Only oversized tokens may shrink below the width of a word.
        if (/\S{24}/u.test(cell.textContent)) cell.classList.add("rp-token");
        if (block.align?.[c] && block.align[c] !== "left") cell.style.textAlign = block.align[c];
        return cell;
      }));
      frag.append(el("table", { className: "rp-table" }, [
        el("thead", {}, [row(block.head ?? [], "th")]),
        el("tbody", {}, (block.rows ?? []).map((cells) => row(cells, "td"))),
      ]));
    } else if (block.kind === "columns") {
      frag.append(el("div", { className: "rp-columns" }, (block.cells ?? []).map((inline) => el("p", {}, [renderInline(inline)]))));
    } else if (block.kind === "hr") {
      frag.append(document.createElement("hr"));
    } else if (block.kind === "image") {
      const uri = dataUris && dataUris.get ? dataUris.get(block.src) : null;
      if (uri) {
        const img = el("img", { className: "rp-img", alt: String(block.alt ?? "") });
        img.src = uri;
        frag.append(img);
      } else {
        const isExternal = /^[a-z][a-z0-9+.-]*:\/\//i.test(String(block.src)) || String(block.src).includes("/");
        const p = el("p", { className: "rp-img-missing" });
        p.textContent = MEDIA_REF.test(String(block.src))
          ? t("[image unavailable: {name}]", { name: block.alt || t("unnamed") })
          : isExternal
            ? t("[external image: {name}]", { name: block.alt || block.src })
            : t("[image unavailable: {name}]", { name: block.alt || t("unnamed") });
        frag.append(p);
      }
    }
  }
  return frag;
}

/** `dataUris` also carries drawn diagrams, keyed by this prefix + source. */
const DIAGRAM_KEY = "diagram:";

/** Mermaid's markup is HTML-flavoured: a label with a line break carries an
 *  unclosed `<br>`, which an <img> (strict XML) refuses, so the picture came
 *  out broken. Parse it as HTML (DOMParser never runs scripts) and write it
 *  back as XML. Core 0.91.1+ already returns XML; this keeps 0.91.0 working. */
export function asXml(svg) {
  const node = new DOMParser().parseFromString(svg, "text/html").body.querySelector("svg");
  return node ? new XMLSerializer().serializeToString(node) : svg;
}

/** Mermaid blocks drawn as SVG by Core (API 1.20). An older Core, or a diagram
 *  that fails to draw, leaves the block as its source code. */
async function drawDiagrams(context, sections, uris) {
  const draw = context.editor?.renderCodeBlockSvg;
  if (typeof draw !== "function") return;
  for (const source of new Set(sections.flatMap((s) => diagramSourcesIn(s.blocks)))) {
    try {
      const svg = await draw("mermaid", source, { mode: "paper" });
      if (svg) uris.set(DIAGRAM_KEY + source, asXml(svg));
    } catch { /* syntax error: print the source instead */ }
  }
}

/** The model + resolved image data URIs → the `<article class="rp-doc">`. */
async function renderReport(model, dataUris, measurementHost) {
  const doc = el("article", { className: "rp-doc" });
  // Measure the very same fixed-size sheets that will be printed. Never put
  // overflow:hidden on a sheet: an impossible layout must fail, not lose text.
  const measure = el("div", { className: "reportit-measure", ariaHidden: "true" }, [doc]);
  measurementHost.append(measure);
  const pages = [];
  let content;
  const newPage = (kind) => {
    const continuedContents = kind === "contents" && pages.some((page) => page.dataset.kind === "contents");
    const page = el("section", { className: "rp-page" });
    page.dataset.kind = kind;
    content = el("div", { className: "rp-page-content rp-body" });
    page.append(content);
    doc.append(page);
    pages.push(page);
    if (continuedContents) content.append(el("h2", { className: "rp-toc-title", textContent: t("Contents · continued") }));
    return content;
  };
  const fits = () => content.scrollHeight <= content.clientHeight + 1;
  const place = (node) => { content.append(node); const ok = fits(); if (!ok) node.remove(); return ok; };
  const textPoint = (node, offset) => {
    const walker = document.createTreeWalker(node, NodeFilter.SHOW_TEXT);
    let text;
    while ((text = walker.nextNode())) {
      if (offset <= text.length) return [text, offset];
      offset -= text.length;
    }
    return [node, node.childNodes.length];
  };
  const piece = (node, start, end) => {
    const range = document.createRange();
    // Anchor at the root so a fragment within a single link, mark or
    // list item retains its enclosing element.
    range.setStart(node, 0);
    range.setEnd(...textPoint(node, end));
    const clone = node.cloneNode(false);
    clone.append(range.cloneContents());
    if (start) {
      range.setStart(clone, 0);
      range.setEnd(...textPoint(clone, start));
      range.deleteContents();
    }
    return clone;
  };
  const splitEnd = (text, start, end) => {
    if (end === text.length || end <= start) return end;
    const prefix = text.slice(start, end);
    const boundary = Math.max(prefix.lastIndexOf(" "), prefix.lastIndexOf("\n"));
    if (boundary > prefix.length * .65) return start + boundary + 1;
    return /[\uD800-\uDBFF]/.test(text[end - 1]) ? end - 1 : end;
  };
  // After a failed placement, keep the heading chain with the next block.
  // A block taller than a sheet must split anyway, so use the remaining
  // space if there is room for a useful first fragment (at least 18 mm).
  const keepHeadings = (splittable) => {
    const headings = [];
    let last = content.lastElementChild;
    while (last?.matches(".rp-section-head,h1,h2,h3,h4,h5,h6")) {
      headings.unshift(last);
      last = last.previousElementSibling;
    }
    if (last && headings.length) {
      if (splittable) {
        content.append(splittable);
        const block = splittable.getBoundingClientRect();
        const body = content.getBoundingClientRect();
        // A repeated table header consumes space before the first cell.
        const start = splittable.tBodies?.[0]?.getBoundingClientRect().top ?? block.top;
        splittable.remove();
        if (block.height > body.height && body.bottom - start >= 18 * 96 / 25.4) return true;
      }
      newPage("case").append(...headings);
    }
    return headings.length > 0;
  };
  // Scale from the SVG viewBox, not the height of its already capped CSS box.
  // Very long chains continue at readable size with a shared strip so text
  // across a sheet boundary can always be read on one of the two sheets.
  function diagram(img) {
    const natural = Number(img.dataset.height);
    if (!natural) {
      if (!place(img)) { keepHeadings(); if (!place(img)) newPage("case").append(img); }
      return;
    }
    const width = parseFloat(img.style.width);
    const maxScale = Math.min(1,content.clientWidth/width);
    const minimum = Math.min(maxScale,Math.max(.6,7*96/72/(Number(img.dataset.font)||16)));
    const lead = content.lastElementChild;
    const intro = lead?.matches("p") && lead.offsetHeight<=72 && lead.previousElementSibling?.matches(".rp-section-head,h1,h2,h3,h4,h5,h6");
    const head = intro ? lead.previousElementSibling : lead;
    if (head?.matches(".rp-section-head")) head.classList.add("rp-compact");
    if (intro) lead.style.marginBottom="4px";
    img.style.maxHeight="none";
    img.style.marginBlock="4px 0";
    function available() {
      content.append(img);
      const space = content.getBoundingClientRect().bottom-img.getBoundingClientRect().top;
      img.remove();
      return Math.floor(space);
    }
    let space = available();
    const cut = Number(img.dataset.cut);
    // A folded chain is tried here and again on a fresh sheet, before slicing.
    function columns() {
      const columnScale = Math.min(1,(content.clientWidth-48)/(2*width),(space-22)/cut,space/(natural-cut));
      if (space>=minimum*natural || columnScale<minimum || !(cut>0 && cut<natural)) return false;
      const pair = el("div",{className:"rp-diagram-columns"});
      for (const [start,end] of [[0,cut],[cut,natural]]) {
        const picture = img.cloneNode();
        picture.style.width = width*columnScale+"px";
        picture.style.height = natural*columnScale+"px";
        picture.style.margin = "0";
        picture.style.transform = "translateY("+(-start*columnScale)+"px)";
        const column = el("div",{className:"rp-diagram-slice"},[picture]);
        column.style.height = (end-start)*columnScale+"px";
        if (!start) {
          const viewport = el("div", { className:"rp-outgoing" }, [picture]);
          viewport.style.height = column.style.height;
          column.style.height = "auto";
          column.append(viewport, el("span",{className:"rp-continues",textContent:t("Continues →")}));
        }
        pair.append(column);
      }
      return place(pair);
    }
    if (columns()) return;
    if (space<minimum*natural) {
      const group = [];
      if (intro) group.unshift(lead);
      let prev = head;
      while (prev?.matches(".rp-section-head,h1,h2,h3,h4,h5,h6")) {
        group.unshift(prev);
        prev = prev.previousElementSibling;
      }
      if (prev) {
        newPage("case").append(...group);
        space = available();
        if (columns()) return;
      }
    }
    const scale = Math.min(maxScale,Math.max(minimum,space/natural));
    const height = Math.round(natural*scale);
    img.style.width = width*scale+"px";
    img.style.height = height+"px";
    if (height<=space && place(img)) return;
    img.style.marginBlock="0";
    let offset = 0;
    while (offset<height) {
      if (space<120) { newPage("case"); space=content.clientHeight; }
      if (space<120) throw new Error(t("An image or block cannot fit on an A4 page."));
      const slice = el("div",{className:"rp-diagram-slice"});
      const picture = img.cloneNode();
      picture.style.transform = "translateY("+(-offset)+"px)";
      slice.style.height = Math.min(space,height-offset)+"px";
      slice.append(picture);
      content.append(slice);
      if (offset+space>=height) break;
      offset += space-48;
      newPage("case");
      space=content.clientHeight;
    }
  }
  // Split only oversized text blocks, preserving inline marks with DOM ranges.
  // Whole ordinary paragraphs move to the next sheet; long paragraphs/code can
  // continue across sheets without a clipping boundary or a fixed footer overlap.
  const flow = (node, kind = "case") => {
    if (place(node)) return;
    if (kind === "case" && keepHeadings(node.textContent ? node : null)) {
      if (place(node)) return;
      // Even a fresh page cannot hold both. Split text below the heading.
      if (!node.textContent) {
        newPage(kind);
        if (place(node)) return;
      }
    } else if (content.childNodes.length) {
      const previous = content;
      newPage(kind);
      if (place(node)) return;
      // An oversized block must use the remaining space after its heading,
      // not strand that heading on an otherwise empty sheet.
      pages.pop().remove();
      content = previous;
    }
    const full = node.textContent || "";
    if (!full.length) throw new Error(t("An image or block cannot fit on an A4 page."));
    let start = 0;
    while (start < full.length) {
      let low = start + 1, high = full.length, best = start;
      while (low <= high) {
        const middle = Math.floor((low + high) / 2);
        const test = piece(node, start, middle);
        if (place(test)) { test.remove(); best = middle; low = middle + 1; }
        else high = middle - 1;
      }
      best = splitEnd(full, start, best);
      // Keep short final code lines with their predecessor.
      if (node.tagName==="PRE" && best>start && best<full.length && !full.slice(best).trimEnd().includes("\n")) {
        const previous = full.lastIndexOf("\n",best-2)+1;
        if (previous>start && full.slice(start,previous).includes("\n")) best=previous;
      }
      if (best === start && content.childNodes.length) { newPage(kind); continue; }
      if (best === start) throw new Error(t("This block cannot fit safely on an A4 page."));
      const part = piece(node, start, best);
      if (start && part.matches("ol,ul")) part.classList.add("rp-continued");
      content.append(part);
      start = best;
      if (start < full.length) newPage(kind);
    }
  };
  try {
  await document.fonts.ready;
  for (const part of model.parts ?? (model.coverEnabled === false ? ["contents","body"] : ["cover", "contents", "body"])) {
    if (part === "cover") {
      newPage("cover");
      const cover = el("header", { className: "rp-cover" });
      if (model.cover.logos.length) {
        const logos = el("div", { className: "rp-cover-logos" });
        for (const [index, uri] of model.cover.logos.entries()) logos.append(el("img", { src: uri, alt: index ? t("Client logo") : t("Company logo") }));
        cover.append(logos);
      }
      cover.append(el("p", { className: "rp-cover-eyebrow", textContent: model.parts ? t("Report").toLocaleUpperCase() : "REPORT" }),
        el("h1", { className: "rp-title", textContent: model.cover.title }),
        el("p", { className: "rp-date", textContent: model.cover.dateText }));
      if (model.cover.description) {
        cover.append(el("p", { className: "rp-desc", textContent: model.cover.description }));
      }
      content.append(cover);
      await Promise.all([...cover.querySelectorAll("img")].map((img) => img.decode().catch(() => {})));
      if (!fits()) throw new Error(t("The cover is too long. Shorten the report title or description."));

    } else if (part === "contents") {
      newPage("contents");
      content.append(el("h2", { className: "rp-toc-title", textContent: t("Contents") }));
      for (const [position, title] of model.toc.entries()) {
        const index = model.targets?.[position] ?? position;
        // An in-document link, not a URL — Chromium's print-to-PDF keeps a
        // same-document `href="#id"` as a clickable internal link in the
        // resulting PDF when the target element carries a matching `id`
        // (set on each section's heading below), so this costs nothing extra
        // at print time.
        const row = el("a", { className: "rp-toc-entry", href: `#rp-section-${index}` }, [
          el("span", { className: "rp-toc-number", textContent: model.parts ? "" : String(index + 1).padStart(2, "0") }),
          el("span", { textContent: title }),
        ]);
        if (model.parts) {
          row.firstChild.remove();
          row.append(el("span", { className: "rp-toc-page" }));
        }
        const before = pages.length;
        flow(row, "contents");
        if (pages.length > before) content.dataset.continued = "contents";
      }

    } else {
      for (const [index, section] of part === "history" ? [[model.sections.length, model.history]] : model.sections.entries()) {
        if (part === "history" || index === 0 || !model.continuous) newPage("case");
        const heading = el("header", { className: "rp-section-head", id: `rp-section-${index}` }, [
          el("h2", { className: "rp-section-title", textContent: section.title }),
        ]);
        if (section.type) heading.append(el("p", { className: "rp-section-type", textContent: section.type }));
        if (section.properties.length) {
          const propsList = el("dl", { className: "rp-section-props" });
          for (const p of section.properties) {
            propsList.append(el("div",{},[el("dt", { textContent: p.label }), el("dd", { textContent: p.value })]));
          }
          heading.append(propsList);
        }
        const blocks = [...renderBlocks(section.blocks, dataUris).childNodes];
        flow(heading);
        const flowBlock = (block) => {
          if (block.tagName === "BLOCKQUOTE") {
            for (const child of [...block.children]) {
              const quote = block.cloneNode(false); quote.append(child); flow(quote);
            }
          } else if (block.tagName === "OL" || block.tagName === "UL") {
            for (const [itemIndex, item] of [...block.children].entries()) {
              const list = block.cloneNode(false);
              if (block.tagName === "OL") list.start = (block.start || 1) + itemIndex;
              list.append(item); flow(list);
            }
          } else if (block.classList?.contains("rp-diagram")) {
            diagram(block);
          } else if (block.tagName === "TABLE" && block.tBodies[0]?.rows.length) {
            if (part === "history") block.classList.add("rp-history");
            // If even the minimum widths exceed the sheet, allow emergency
            // wrapping for this table and all its continuation fragments.
            if (!block.classList.contains("rp-fields")) {
              content.append(block);
              if (block.offsetWidth > content.clientWidth + 1) block.classList.add("rp-tight");
              block.remove();
            }
            // Row by row; a table that runs onto the next sheet repeats its header there.
            const fresh = () => el("table", { className: block.className }, [block.tHead.cloneNode(true), document.createElement("tbody")]);
            let table = null;
            for (const row of [...block.tBodies[0].rows]) {
              if (table) { table.tBodies[0].append(row); if (fits()) continue; row.remove(); }
              table = fresh();
              table.tBodies[0].append(row);
              if (place(table)) continue;
              if (!keepHeadings(table) && content.childNodes.length) newPage("case");
              if (place(table)) continue;
              // Too tall alongside its heading or on an empty sheet. Measure each cell with the
              // repeated header and all previously fitted cells in place.
              const cells = [...row.cells];
              const offsets = cells.map(() => 0);
              do {
                table = fresh();
                const fragment = row.cloneNode(false);
                fragment.append(...cells.map(cell => cell.cloneNode(false)));
                table.tBodies[0].append(fragment);
                content.append(table);
                let advanced = false;
                for (const [i, cell] of cells.entries()) {
                  const start = offsets[i];
                  const text = cell.textContent;
                  if (start === text.length) continue;
                  let low = start + 1, high = text.length, best = start;
                  while (low <= high) {
                    const end = Math.floor((low + high) / 2);
                    fragment.cells[i].replaceWith(piece(cell, start, end));
                    if (fits()) { best = end; low = end + 1; }
                    else high = end - 1;
                  }
                  best = splitEnd(text, start, best);
                  fragment.cells[i].replaceWith(best > start ? piece(cell, start, best) : cell.cloneNode(false));
                  offsets[i] = best;
                  if (best > start) advanced = true;
                }
                if (!advanced || !fits()) throw new Error(t("This block cannot fit safely on an A4 page."));
                if (cells.every((cell, i) => offsets[i] === cell.textContent.length)) break;
                newPage("case");
              } while (true);
            }
          } else flow(block);
        };
        for (const block of blocks) {
          if (block.tagName === "IMG") await block.decode().catch(() => {});
          if (block.classList?.contains("rp-fields")) await Promise.all([...block.querySelectorAll("img")].map(img => img.decode().catch(() => {})));
          flowBlock(block);
        }
      }

    }
  }
  if (model.parts) {
    const positions = new Map(pages.map((page, i) => [page, i + 1]));
    for (const row of doc.querySelectorAll(".rp-toc-entry")) {
      const target = doc.querySelector(row.getAttribute("href"));
      row.lastChild.textContent = positions.get(target.closest(".rp-page"));
    }
  }
  const footer = model.footer ?? { note: "", logoUri: "" };
  for (const [index, page] of pages.entries()) {
    if (!footer.note && !footer.logoUri && !footer.pageNumbers) continue;
    const foot = el("footer", { className: "rp-footer" });
    foot.dataset.align = footer.align;
    const branding = el("div", { className: "rp-footer-branding" });
    if (footer.logoUri) {
      const logo = el("img", { className: "rp-footer-logo", alt: "" });
      logo.src = footer.logoUri;
      branding.append(logo);
    }
    if (footer.note) branding.append(el("span", { className: "rp-footer-note", textContent: footer.note }));
    foot.append(branding);
    if (footer.pageNumbers) foot.append(el("span", { className: "rp-page-number", textContent: `${index + 1} / ${pages.length}` }));
    page.append(foot);
  }
  await Promise.all([...doc.querySelectorAll("img")].map((img) => img.decode().catch(() => {})));
  for (const page of pages) {
    const body = page.querySelector(".rp-page-content");
    const foot = page.querySelector(".rp-footer");
    if (body.scrollHeight > body.clientHeight + 1 || (foot && foot.getBoundingClientRect().top < body.getBoundingClientRect().bottom + 8)) {
      throw new Error(t("The footer is too tall. Use a shorter footer note or a smaller logo."));
    }
  }
  doc.remove();
  return doc;
  } finally { measure.remove(); }
}

// ------------------------------------------------------------- image loading

const IMAGE_BUDGET_BYTES = 48 * 1024 * 1024; // base64 total
const IMAGE_CONCURRENCY = 4;

/** In-memory only. Re-opening the ReportIt view within one app session brings
 *  back the last title / description / filters / selection; an app restart
 *  clears it. Deliberately not the plugin storage API — this plugin writes
 *  nothing and persists nothing across sessions (see self-check). */
let builderMemory = null;

/**
 * Read the referenced images with a small fixed concurrency, stopping once the
 * running base64 total passes the budget. Returns `{ uris, missing, budget }`:
 * a `Map<ref, dataUri>`, the count that could not be read, and whether the
 * budget was hit. `alive()` lets the caller abort on dispose.
 */
async function loadImages(context, refs, onProgress, alive) {
  const uris = new Map();
  let missing = 0;
  let total = 0;
  let budgetHit = false;
  let done = 0;
  const queue = [...refs];

  const worker = async () => {
    while (queue.length && alive() && !budgetHit) {
      const ref = queue.shift();
      try {
        const base64 = await context.data.media.read(ref);
        if (!alive()) return;
        total += base64.length;
        if (total > IMAGE_BUDGET_BYTES) { budgetHit = true; missing += 1; }
        else uris.set(ref, `data:${mimeForExt(ref)};base64,${base64}`);
      } catch {
        missing += 1;
      }
      done += 1;
      onProgress(done, refs.length);
    }
  };

  await Promise.all(Array.from({ length: Math.min(IMAGE_CONCURRENCY, refs.length) }, worker));
  // whatever the workers left when the budget tripped
  missing += queue.length;
  return { uris, missing, budgetHit };
}

// ---------------------------------------------------------------- builder UI

function typeLabel(type) {
  const raw = String(type ?? "note");
  const bare = (raw.includes(".") ? raw.slice(raw.lastIndexOf(".") + 1) : raw).replaceAll("_", " ");
  return bare.charAt(0).toUpperCase() + bare.slice(1);
}

/** camelCase/kebab-case schema field name → a readable label, e.g. "dueDate"
 *  → "Due date". Mirrors `labelOf` in `PropertiesEditor.tsx` — schema fields
 *  carry no label of their own, so both places derive the same one. */
function propLabelOf(name) {
  const withoutTrailingId = String(name ?? "").replace(/Id$/, "");
  const spaced = withoutTrailingId.replaceAll("-", " ").replace(/([a-z0-9])([A-Z])/g, "$1 $2");
  return spaced.charAt(0).toUpperCase() + spaced.slice(1);
}

/** Every note's custom properties, two flavours (see `properties-ui.tsx` /
 *  `PropertiesEditor.tsx`): per-type schema fields (`types.schema.fields`,
 *  no built-in label) and per-note ad-hoc `_customFields` (their own
 *  label). Returns `{ catalog, valuesById }`: `catalog` is the deduplicated
 *  `{key,label}` list across every note in the pool, for the picker;
 *  `valuesById` maps note id → `{key: value}` for every key it actually has
 *  set (empty/undefined values are dropped, so "does this note have it" is
 *  just a `has()` away). */
export function collectProperties(pool, typesByName) {
  const catalog = new Map(); // key -> label
  const valuesById = new Map();
  for (const o of pool) {
    let raw;
    try { raw = JSON.parse(o.props || "{}"); } catch { raw = {}; }
    const values = {};
    const schemaFields = parseTypeSchemaFields(typesByName.get(o.type));
    for (const key of Object.keys(schemaFields)) {
      if (!catalog.has(key)) catalog.set(key, propLabelOf(key));
      const v = raw[key];
      if (v !== undefined && v !== null && String(v).trim() !== "") values[key] = v;
    }
    const customFields = Array.isArray(raw._customFields) ? raw._customFields : [];
    for (const field of customFields) {
      if (!field || typeof field.key !== "string" || typeof field.label !== "string") continue;
      if (!catalog.has(field.key)) catalog.set(field.key, field.label);
      const v = raw[field.key];
      if (v !== undefined && v !== null && String(v).trim() !== "") values[field.key] = v;
    }
    if (Object.keys(values).length) valuesById.set(o.id, values);
  }
  return { catalog: [...catalog].map(([key, label]) => ({ key, label })), valuesById };
}

function parseTypeSchemaFields(type) {
  if (!type) return {};
  try {
    const schema = JSON.parse(type.schema);
    return schema && typeof schema.fields === "object" && schema.fields ? schema.fields : {};
  } catch { return {}; }
}

function formatDate(date) {
  // Always English — the document is for a client or a manager, and the rest
  // of the report chrome (headings, "Contents") is English too.
  try {
    return date.toLocaleDateString("en-GB", { year: "numeric", month: "long", day: "numeric" });
  } catch {
    return date.toISOString().slice(0, 10);
  }
}

// NO-390: line icons for the side nav and the outlined mark beside each view's title.
// Popovers sit in the top layer at fixed coordinates taken from their
// anchor. Place them as they open and again while the window resizes.
function keepPlaced(menu, place) {
  menu.addEventListener("beforetoggle", e => { if (e.newState === "open") place(); });
  menu.addEventListener("toggle", e => {
    if (e.newState === "open") addEventListener("resize", place);
    else removeEventListener("resize", place);
  });
}

const ICONS = {
  filter: "M3 6h18M6 12h12M9 18h6",
  note: "M5 2h9l5 5v15H5zM14 2v6h5M9 12h6M9 16h6",
  outline: "M8 5h13M8 12h13M8 19h13M3 5h1M3 12h1M3 19h1",
  profiles: "M4 21v-3q0-5 8-5t8 5v3M16 6a4 4 0 1 1-8 0 4 4 0 1 1 8 0",
  properties: "M3 3h9l10 10-9 9L3 12zM8 8h1",
  templates: "M3 4h18v16H3zM3 10h18M10 10v10",
  cover: "M2 4l10 2 10-2v15l-10 2-10-2zM12 6v15",
  history: "M3 12a9 9 0 1 0 3-7L3 8M3 3v5h5M12 7v6l4 2",
  quick: "M13 2L4 14h7l-1 8 9-12h-7z",
  search: "M11 18a7 7 0 1 0 0-14 7 7 0 0 0 0 14zM21 21l-5-5",
  chevron: "M6 9l6 6 6-6",
  next: "M9 6l6 6-6 6",
  back: "M19 12H5M12 19l-7-7 7-7",
};
const DOC_ICONS = ["cover","profiles","properties","templates","cover","history"];
const QUICK_ICONS = ["outline","templates","cover"];
const NAV_ICONS = ["outline","profiles","properties","templates","cover","history"];
function icon(name, className = "ri-icon") {
  const svg = document.createElementNS("http://www.w3.org/2000/svg","svg");
  svg.setAttribute("viewBox","0 0 24 24");
  svg.setAttribute("aria-hidden","true");
  svg.setAttribute("class",className);
  const path = document.createElementNS(svg.namespaceURI,"path");
  path.setAttribute("d",ICONS[name]);
  svg.append(path);
  return svg;
}
// The outlined icon box beside a view's title, as in Notible Settings.
function mark(name) { return el("span",{className:"ri-mark"},[icon(name)]); }

function navigation(names, active, choose) {
  const search = el("input",{className:"reportit-search",placeholder:t("Find a setting"),ariaLabel:t("Find a setting")});
  const find = el("div",{className:"ri-find"},[icon("search"),search,el("kbd",{textContent:"Ctrl K",ariaHidden:"true"})]);
  const nav = el("nav",{className:"ri-nav"},[find]);
  const icons = names.length===3 ? QUICK_ICONS : NAV_ICONS;
  names.forEach((name,i)=>{
    const button = el("button",{type:"button",className:"reportit-chip",onclick:()=>choose(i)});
    button.append(icon(icons[i]),name);
    button.setAttribute("aria-current",String(active===i));
    nav.append(button);
  });
  search.oninput=()=>{
    for(const b of nav.querySelectorAll("button")) b.hidden=!b.textContent.toLocaleLowerCase().includes(search.value.trim().toLocaleLowerCase());
  };
  search.onkeydown=e=>{
    if(e.key==="Enter") nav.querySelector("button:not([hidden])")?.click();
    if(e.key==="Escape"){search.value="";search.oninput();}
  };
  return nav;
}

function mountSurface(context, { container }) {
  const root = el("div", { className: "reportit" });
  root.append(el("style", { textContent: styles }));
  const shell = el("div", { className: "reportit-shell" });
  root.append(shell);
  container.append(root);

  let disposed = false;
  // Themed Select controls mounted via `context.ui.mountSelect` — each is its
  // own Disposable, torn down alongside the rest of the surface.
  const mountedControls = [];
  shell.append(el("p", { className: "rp-note", textContent: t("Reading the workspace…") }));

  // reparent-print teardown state, set up once
  let printHost = null;
  let savedDocTitle = null;
  const restorePrint = () => {
    if (printHost) {
      for (const link of printHost.querySelectorAll("[data-print-href]")) {
        link.setAttribute("href",link.dataset.printHref);
        delete link.dataset.printHref;
      }
      if (printHost.firstChild && preview) preview.append(printHost.firstChild);
      printHost.remove();
      printHost = null;
    }
    if (savedDocTitle !== null) { document.title = savedDocTitle; savedDocTitle = null; }
  };
  const onAfterPrint = () => restorePrint();
  window.addEventListener("afterprint", onAfterPrint);

  let preview; // filled after generate

  void (async () => {
    let objects;
    let types;
    try {
      objects = await context.data.objects.query({ limit: 5000 });
      types = await context.data.types.list();
    } catch (cause) {
      if (!disposed) shell.replaceChildren(el("p", { className: "rp-note", textContent: String(cause?.message ?? cause) }));
      return;
    }
    if (disposed) return;
    const typesByName = new Map((types ?? []).map((t) => [t.name, t]));

    const readTags = (raw) => {
      try {
        const value = JSON.parse(raw || "{}").tags;
        return Array.isArray(value) ? value.filter((t) => typeof t === "string" && t.trim()) : [];
      } catch { return []; }
    };
    const pool = (objects ?? []).map((o) => ({
      id: o.id,
      title: String(o.title ?? "").trim() || t("Untitled"),
      type: String(o.type ?? "note"),
      content: String(o.content ?? ""),
      parentId: o.parent_id ?? null,
      tags: readTags(o.props),
      props: o.props,
    }));
    const byId = new Map(pool.map((o) => [o.id, o]));
    const { catalog: propertyCatalog, valuesById: propertyValuesById } = collectProperties(pool, typesByName);
    const parentTitles = new Map();
    for (const o of pool) {
      if (o.parentId && byId.has(o.parentId) && !parentTitles.has(o.parentId)) {
        parentTitles.set(o.parentId, byId.get(o.parentId).title);
      }
    }

    shell.replaceChildren();
    if (pool.length === 5000) {
      shell.append(el("p", { className: "rp-note", textContent: t("Showing the first 5000 objects — narrow with a filter to reach the rest.") }));
    }
    if (pool.length === 0) {
      shell.append(el("p", { className: "rp-note", textContent: t("Nothing to put in a report yet.") }));
    }

    // --- state (restored from this session's last builder, if any; ids that
    //     no longer exist in the workspace are dropped)
    const mem = builderMemory ?? {};
    let footerLogoUri = typeof mem.footerLogoUri === "string" && mem.footerLogoUri.startsWith("data:image/") ? mem.footerLogoUri : "";
    const coverLogos = [0, 1].map((i) => typeof mem.coverLogos?.[i] === "string" ? mem.coverLogos[i] : "");
    const selectedIds = Array.isArray(mem.selectedIds) ? mem.selectedIds.filter((id) => pool.some((o) => o.id === id)) : []; // ordered
    const selectedPropKeys = new Set(Array.isArray(mem.propKeys)
      ? mem.propKeys.filter((key) => propertyCatalog.some((p) => p.key === key))
      : ["status", "priority", "due"].filter((key) => propertyCatalog.some((p) => p.key === key)));
    const filters = {
      types: new Set(Array.isArray(mem.types) ? mem.types : []),
      container: typeof mem.container === "string" ? mem.container : "",
      search: typeof mem.search === "string" ? mem.search : "",
      tag: typeof mem.tag === "string" ? mem.tag : "",
    };
    const saveMemory = () => {
      builderMemory = {
        title: titleInput.value,
        description: descInput.value,
        footerNote: footerNoteInput.value,
        footerLogoUri,
        coverLogos: [...coverLogos],
        pageFlow, quickLinks, quickCover,
        footerAlign: footerAlignValue,
        pageNumbers: numberPages,
        types: [...filters.types],
        container: filters.container,
        search: filters.search,
        tag: filters.tag,
        selectedIds: [...selectedIds],
        propKeys: [...selectedPropKeys],
        showType: showType.checked,
        taskTable: taskTable.checked,
      };
    };

    const builder = el("div", { className: "reportit-builder" });
    const poolCol = el("div", { className: "reportit-col" });
    const pickCol = el("div", { className: "reportit-col" });
    builder.append(poolCol, pickCol);
    shell.append(builder);

    // --- pool column
    const typeSet = [...new Set(pool.map((o) => o.type))].sort();
    const filterBar = el("div", { className: "reportit-filters" });
    const typeChips = el("div", { className: "reportit-typechips" });
    for (const type of typeSet) {
      const chip = el("button", { type: "button", className: "reportit-chip", textContent: typeLabel(type) });
      chip.dataset.on = filters.types.has(type) ? "yes" : "no";
      chip.addEventListener("click", () => {
        if (filters.types.has(type)) { filters.types.delete(type); chip.dataset.on = "no"; }
        else { filters.types.add(type); chip.dataset.on = "yes"; }
        chip.setAttribute("aria-pressed", String(filters.types.has(type)));
        renderPool();
      });
      chip.setAttribute("aria-pressed", String(filters.types.has(type)));
      typeChips.append(chip);
    }
    // Container / tag filters use the host's themed Select (`context.ui.mountSelect`,
    // API 1.11) rather than a native <select> — a native control looks like
    // every other browser page, not like the app's own `nb-select` dropdowns
    // (see the Footer alignment control below for the same reasoning).
    const containerOptions = [
      { value: "", label: t("Any container") },
      ...[...parentTitles].sort((a, b) => a[1].localeCompare(b[1])).map(([pid, title]) => ({ value: pid, label: title })),
    ];
    if (!containerOptions.some((o) => o.value === filters.container)) filters.container = ""; // drop a remembered id that no longer resolves
    const containerMount = el("div", { className: "reportit-select-mount" });
    mountedControls.push(context.ui.mountSelect(containerMount, {
      value: filters.container,
      options: containerOptions,
      ariaLabel: t("Container"),
      onChange: (value) => { filters.container = value; renderPool(); },
    }));
    // Tag filter: union of every object's props.tags. Hidden entirely when the
    // workspace has no tags, so it does not add a dead control to the bar.
    const allTags = [...new Set(pool.flatMap((o) => o.tags))].sort((a, b) => a.localeCompare(b));
    filters.tag = allTags.includes(filters.tag) ? filters.tag : "";
    const tagMount = el("div", { className: "reportit-select-mount", hidden: allTags.length === 0 });
    mountedControls.push(context.ui.mountSelect(tagMount, {
      value: filters.tag,
      options: [{ value: "", label: t("Any tag") }, ...allTags.map((tag) => ({ value: tag, label: tag }))],
      ariaLabel: t("Tag"),
      onChange: (value) => { filters.tag = value; renderPool(); },
    }));
    const searchInput = el("input", { className: "reportit-search", type: "search", placeholder: t("Search titles…") });
    searchInput.value = filters.search;
    searchInput.addEventListener("input", () => { filters.search = searchInput.value.trim().toLowerCase(); renderPool(); });
    const typeSummary = el("strong");
    const typeDetails = el("div",{className:"ri-search-menu",popover:"auto"},[typeSummary,typeChips]);
    const filter = el("button",{type:"button",className:"ri-filter-button",ariaLabel:t("Filter")},[icon("filter")]);
    filter.popoverTargetElement = typeDetails;
    keepPlaced(typeDetails,()=>{
      const rect = filterBar.getBoundingClientRect();
      typeDetails.style.right = Math.max(8,innerWidth-rect.right)+"px";
      typeDetails.style.top = rect.bottom+4+"px";
      typeDetails.style.maxHeight = Math.max(100,innerHeight-rect.bottom-16)+"px";
    });
    filterBar.append(icon("search"),searchInput,filter,typeDetails);
    const poolCount = el("span", { className: "reportit-count" });
    poolCol.append(
      el("h3", { className: "reportit-col-head reportit-pool-head" }, [textNode(t("Choose content")), poolCount]),
    );

    const poolList = el("div", { className: "reportit-list" });
    const selectAll = el("input", { type: "checkbox", className: "nb-check" });
    const selectAllText = el("span", { textContent: t("Select all results") });
    typeDetails.append(el("label", { className: "reportit-select-all" }, [selectAll, selectAllText]));
    poolCol.append(el("div",{className:"ri-results"},[filterBar,poolList]));
    const clearBtn = el("button", { type: "button", className: "reportit-bulk", textContent: t("Clear selection") });


    const matchesFilters = (o) => {
      if (filters.types.size && !filters.types.has(o.type)) return false;
      if (filters.container && o.parentId !== filters.container) return false;
      if (filters.tag && !o.tags.includes(filters.tag)) return false;
      if (filters.search && !o.title.toLowerCase().includes(filters.search)) return false;
      return true;
    };

    selectAll.addEventListener("change", () => {
      const matching = new Set(pool.filter(matchesFilters).map((o) => o.id));
      if (selectAll.checked) {
        for (const id of matching) if (!selectedIds.includes(id)) selectedIds.push(id);
      } else {
        // Deselect only this filtered list; selections outside it stay intact.
        for (let i = selectedIds.length - 1; i >= 0; i -= 1) if (matching.has(selectedIds[i])) selectedIds.splice(i, 1);
      }
      renderPicks();
      renderPool();
    });
    clearBtn.addEventListener("click", () => {
      selectedIds.length = 0;
      renderPicks();
      renderPool();
    });

    function renderPool() {
      poolList.replaceChildren();
      const rows = pool.filter(matchesFilters);
      poolCount.textContent = rows.length === pool.length ? `${pool.length}` : `${rows.length} / ${pool.length}`;
      const unpicked = rows.filter((o) => !selectedIds.includes(o.id)).length;
      selectAll.disabled = rows.length === 0;
      selectAll.checked = rows.length > 0 && unpicked === 0;
      selectAll.indeterminate = unpicked > 0 && unpicked < rows.length;
      selectAllText.textContent = t("Select all results ({count})", { count: rows.length });
      typeSummary.textContent = filters.types.size ? t("Types")+" · "+filters.types.size : t("Types · All");
      filter.title = typeSummary.textContent;
      filter.classList.toggle("ri-active",!!filters.types.size);
      clearBtn.disabled = selectedIds.length === 0;
      for (const o of rows) {
        const row = el("label", { className: "reportit-poolrow" });
        const box = el("input", { type: "checkbox", className: "nb-check" });
        box.checked = selectedIds.includes(o.id);
        box.addEventListener("change", () => {
          if (box.checked) { if (!selectedIds.includes(o.id)) selectedIds.push(o.id); }
          else { const at = selectedIds.indexOf(o.id); if (at >= 0) selectedIds.splice(at, 1); }
          renderPicks();
          renderPool();
        });
        row.append(box, el("span", { className: "reportit-poolrow-title", textContent: o.title }), el("span", { className: "reportit-poolrow-type", textContent: typeLabel(o.type) }));
        poolList.append(row);
      }
      if (!rows.length) poolList.append(el("p", { className: "rp-note", textContent: t("No objects match the filters.") }));
      saveMemory();
    }

    // --- pick column
    const pickCount = el("span", { className: "reportit-count" });
    pickCol.append(el("h3", { className: "reportit-col-head" }, [textNode(t("Report details")), pickCount]));
    const titleInput = el("input", { className: "reportit-title-input", type: "text", value: typeof mem.title === "string" ? mem.title : "" });
    const descInput = el("textarea", { className: "reportit-desc-input", rows: 2 });
    descInput.value = typeof mem.description === "string" ? mem.description : "";
    descInput.addEventListener("input", saveMemory);
    pickCol.append(titleInput, descInput);

    // Optional page footer: a note (e.g. "Confidential") and/or a small logo.
    // The logo is read from a local file into a data: URI here — no upload, no
    // network, nothing persisted past this app session.
    const footerFields = el("div", { className: "reportit-footer-fields" });
    footerFields.append(el("h3", { className: "reportit-col-head", textContent: t("Page footer (optional)") }));
    const footerNoteInput = el("input", { className: "reportit-title-input", type: "text", placeholder: t("Footer note, e.g. Confidential"), value: typeof mem.footerNote === "string" ? mem.footerNote : "" });
    footerNoteInput.addEventListener("input", saveMemory);
    footerNoteInput.maxLength = 240;
    let pageFlow = mem.pageFlow === "continuous" ? "continuous" : "separate";
    // The same switch nodes move between Selection and Page layout.
    function printSwitch(label, initial, change) {
      const control = el("button", {type:"button", className:"reportit-chip ri-switch", textContent:label});
      control.setAttribute("aria-pressed", String(initial));
      control.onclick = () => {
        const on = control.getAttribute("aria-pressed") !== "true";
        control.setAttribute("aria-pressed", String(on));
        change(on);
        saveMemory();
      };
      return control;
    }
    let quickLinks = mem.quickLinks !== false, quickCover = mem.quickCover !== false;
    const linkSwitch = printSwitch(t("Clickable contents in PDF"),quickLinks,on=>{ quickLinks=on; });
    const coverSwitch = printSwitch(t("Cover"),quickCover,on=>{ quickCover=on; numberLabel(); });
    const flowSwitch = printSwitch(t("Each note on a new page"), pageFlow === "separate",
      on => { pageFlow = on ? "separate" : "continuous"; });
    flowSwitch.title = t("Turn off to let notes flow continuously.");
    let footerAlignValue = mem.footerAlign === "left" ? "left" : "right";
    const footerAlignMount = el("div", { className: "reportit-select-mount" });
    mountedControls.push(context.ui.mountSelect(footerAlignMount, {
      value: footerAlignValue,
      options: [{ value: "left", label: t("Footer on the left") }, { value: "right", label: t("Footer on the right") }],
      ariaLabel: t("Footer alignment"),
      onChange: (value) => { footerAlignValue = value; saveMemory(); },
    }));
    let numberPages = mem.pageNumbers === true;
    const numberSwitch = printSwitch("", numberPages,
      on => { numberPages = on; });
    const numberLabel = () => { numberSwitch.textContent = quickCover ? t("Number pages (including cover)") : t("Number pages"); };
    numberLabel();
    const logoInput = el("input", { className: "reportit-logo-input-native", type: "file", accept: "image/png,image/jpeg,image/webp,image/gif", hidden: true });
    const logoChoose = el("button", { type: "button", className: "ri-pill", textContent: t("Choose image"), ariaLabel: t("Choose footer logo") });
    const logoStatus = el("span", { className: "reportit-logo-status", textContent: t("No logo chosen") });
    const logoPreview = el("img", { className: "reportit-logo-preview", alt: "", hidden: true });
    const logoClear = el("button", { type: "button", className: "ri-pill", textContent: t("Remove logo"), hidden: true });
    logoChoose.addEventListener("click", () => logoInput.click());
    const syncLogo = () => {
      logoPreview.hidden = !footerLogoUri;
      if (footerLogoUri) logoPreview.src = footerLogoUri;
      logoClear.hidden = !footerLogoUri;
      logoStatus.textContent = footerLogoUri ? t("Logo selected") : t("No logo chosen");
    };
    logoInput.addEventListener("change", () => {
      const file = logoInput.files && logoInput.files[0];
      logoInput.value = "";
      if (!file) return;
      if (!/^image\/(png|jpeg|webp|gif)$/.test(file.type)) { context.ui.notice(t("Choose a PNG, JPEG, WebP or GIF image.")); return; }
      if (file.size > 512 * 1024) { context.ui.notice(t("Footer logo must be under 512 KB.")); return; }
      const reader = new FileReader();
      reader.onload = () => { if (disposed) return; footerLogoUri = String(reader.result || ""); saveMemory(); syncLogo(); };
      reader.onerror = () => context.ui.notice(t("Could not read that image."));
      reader.readAsDataURL(file);
    });
    logoClear.addEventListener("click", () => { footerLogoUri = ""; saveMemory(); syncLogo(); });
    // NO-390: the footer is one card of rows, like the cover logos above it.
    footerFields.append(el("div", { className: "ri-card ri-footer-card" }, [
      el("div", { className: "reportit-bulkrow" }, [el("span", { textContent: t("Text") }), footerNoteInput]),
      el("div", { className: "reportit-bulkrow" }, [el("span", { textContent: t("Logo") }), logoInput, logoStatus, logoPreview, logoClear, logoChoose]),
      el("div", { className: "reportit-bulkrow" }, [el("span", { textContent: t("Footer alignment") }), footerAlignMount]),
    ]));
    const logoCard = el("div", { className:"ri-card ri-cover-logos" });
    const coverFields = el("section", { className:"reportit-col" }, [
      el("h3", { className:"reportit-col-head", textContent:t("Cover logos (optional)") }), logoCard
    ]);
    for (const [index, label] of [t("Company logo"), t("Client logo")].entries()) {
      const input = el("input", { type: "file", accept: "image/png,image/jpeg,image/webp,image/gif", hidden: true });
      const choose = el("button", { type: "button", className: "ri-pill", textContent: t("Choose image"), ariaLabel: t("Choose {label}", { label }) });
      const thumbnail = el("img", { className: "reportit-logo-preview", alt: label });
      const remove = el("button", { type: "button", className: "ri-pill", textContent: t("Remove"), ariaLabel: t("Remove {label}", { label }) });
      const sync = () => { thumbnail.hidden = remove.hidden = !coverLogos[index]; if (coverLogos[index]) thumbnail.src = coverLogos[index]; };
      choose.addEventListener("click", () => input.click());
      remove.addEventListener("click", () => { coverLogos[index] = ""; sync(); saveMemory(); });
      input.addEventListener("change", () => {
        const file = input.files?.[0]; input.value = "";
        if (!file) return;
        if (file.size > 512 * 1024 || !/^image\/(png|jpeg|webp|gif)$/.test(file.type)) { context.ui.notice(t("Choose a PNG, JPEG, WebP or GIF logo under 512 KB.")); return; }
        const reader = new FileReader();
        reader.onload = () => { if (disposed) return; coverLogos[index] = String(reader.result || ""); sync(); saveMemory(); };
        reader.onerror = () => context.ui.notice(t("Could not read that image."));
        reader.readAsDataURL(file);
      });
      logoCard.append(el("div", { className:"reportit-bulkrow" }, [
        el("span", { textContent:label }), input, thumbnail, remove, choose
      ]));
      sync();
    }
    syncLogo();
    // Properties to print under each section's title — a workspace-wide
    // picklist of the custom property keys found on any note in the pool
    // (schema fields + per-note `_customFields`, see `collectProperties`).
    // A note missing a checked key just skips that line at render time, so
    // one picklist covers notes whose fields differ (see design discussion:
    // per-note picking was ruled out as a v2, not now).
    // Properties to print under each section's title. Chips are scoped to
    // the *currently selected* sections, not the whole workspace pool — a
    // flat union across every type in the workspace (Task/Project/Note, each
    // with its own schema) grows into a wall of unrelated fields (Budget,
    // Milestone, Cycle, ...) the moment a report mixes types; showing only
    // keys at least one selected note actually has keeps it to what's
    // relevant for THIS report. A checked key stays checked even if it
    // scrolls out of the visible set (e.g. every note carrying it gets
    // removed) — it reappears, still checked, if a matching note comes back.
    const showType = el("input", { type: "checkbox", className: "nb-check", checked: mem.showType !== false });
    showType.addEventListener("change", saveMemory);
    const taskTable = el("input", { type: "checkbox", className: "nb-check", checked: mem.taskTable === true });
    taskTable.addEventListener("change", saveMemory);
    const propertyChips = el("div", { className: "reportit-typechips" });
    function renderPropertyChips() {
      propertyChips.replaceChildren();
      const visible = propertyCatalog.filter((p) => selectedIds.some((id) => propertyValuesById.get(id)?.[p.key] !== undefined));
      for (const { key, label } of visible) {
        const chip = el("button", { type: "button", className: "reportit-chip", textContent: label });
        chip.dataset.on = selectedPropKeys.has(key) ? "yes" : "no";
        chip.addEventListener("click", () => {
          if (selectedPropKeys.has(key)) { selectedPropKeys.delete(key); chip.dataset.on = "no"; }
          else { selectedPropKeys.add(key); chip.dataset.on = "yes"; }
          saveMemory();
        });
        propertyChips.append(chip);
      }
      if (!visible.length) propertyChips.append(el("p", { className: "rp-note", textContent: t("None of the selected sections have a custom property.") }));
    }
    const propertiesDetails = el("details", { className: "reportit-type-filter", hidden: propertyCatalog.length === 0 }, [
      el("summary", { textContent: t("Properties to include") }),
      el("label", { className: "reportit-select-all" }, [showType, textNode(t("Show note type (Task, Project, …)"))]),
      el("label", { className: "reportit-select-all" }, [taskTable, textNode(t("Tasks and issues as one table (title, status, priority, due)"))]),
      propertyChips,
    ]);
    const pickList = el("div", { className: "reportit-list reportit-picklist" });
    pickCol.append(el("h3", { className: "reportit-col-head reportit-selection-head", textContent: t("Sections · drag to reorder") }), pickList, propertiesDetails, coverFields, footerFields);
    const generateBtn = el("button", { type: "button", className: "reportit-generate", textContent: t("Generate report") });
    pickCol.append(generateBtn);
    const genNote = el("p", { className: "rp-note" });
    pickCol.append(genNote);

    titleInput.addEventListener("input", () => { updateGenerateEnabled(); saveMemory(); });
    function updateGenerateEnabled() {
      required.hidden = !!titleInput.value.trim();
      generateBtn.disabled = selectedIds.length === 0 || titleInput.value.trim() === "";
    }
    const movePick = (from, to) => {
      if (to < 0 || to >= selectedIds.length) return;
      const [moved] = selectedIds.splice(from, 1);
      selectedIds.splice(to, 0, moved);
      renderPicks();
    };

    // pointer-drag reorder (HTML5 DnD is dead in the Tauri webview). The grip
    // is the only control shown at rest — Move up/down stay in the DOM for
    // keyboard and screen-reader users (self-check asserts they exist; a
    // drag gesture alone is not operable without a pointer) but are visually
    // hidden until the row is hovered or a control inside it has focus, via
    // CSS (`:hover`/`:focus-within`), so the default row reads as just the
    // grip instead of grip-plus-two-arrow-buttons.
    //
    // Reorder is "shift to make room, commit on drop" (the Trello/dnd-kit
    // pattern), not "re-render the whole list on every pixel". An earlier
    // version spliced `selectedIds` and called a full `renderPicks()` on
    // every row the pointer crossed — tearing down and recreating every row
    // (fresh elements, fresh listeners) several times a second, with a FLIP
    // animation racing to catch up on each one. That read as ghosting and
    // jitter, because it was: overlapping, restarted transitions on
    // continuously-replaced DOM nodes. Now: `selectedIds` is untouched, and
    // the DOM is untouched, until the pointer is released. While dragging,
    // the only thing that changes is `transform` on existing rows: the
    // dragged one tracks the pointer directly, the rows it has crossed shift
    // by exactly one slot to preview the gap. One cheap style write per
    // move, no rebuild, no listener churn, nothing to race.
    const reduceMotion = typeof matchMedia === "function" && matchMedia("(prefers-reduced-motion: reduce)").matches;

    function renderPicks({ animate = true } = {}) {
      // FLIP: capture every row's position before the rebuild below replaces
      // them, keyed by object id (index shifts on every reorder, id does
      // not). Skipped right after a drag commits — the live shift preview
      // already showed each row exactly where the rebuild is about to put
      // it, so animating "from" the pre-drag position would jump backwards
      // first.
      const oldRects = animate ? new Map() : null;
      if (oldRects) {
        for (const row of pickList.children) {
          if (row.dataset && row.dataset.id) oldRects.set(row.dataset.id, row.getBoundingClientRect());
        }
      }
      pickList.replaceChildren();
      selectedIds.forEach((id, index) => {
        const o = byId.get(id);
        if (!o) return;
        const row = el("div", { className: "reportit-pickrow" });
        row.dataset.index = String(index);
        row.dataset.id = id;
        const upBtn = el("button", { type: "button", className: "reportit-move", textContent: "▲", title: t("Move up") });
        upBtn.disabled = index === 0;
        upBtn.addEventListener("click", () => movePick(index, index - 1));
        const downBtn = el("button", { type: "button", className: "reportit-move", textContent: "▼", title: t("Move down") });
        downBtn.disabled = index === selectedIds.length - 1;
        downBtn.addEventListener("click", () => movePick(index, index + 1));
        const grip = el("button", { type: "button", className: "reportit-grip", textContent: "⠿", title: t("Drag to reorder") });
        grip.addEventListener("pointerdown", (event) => {
          if (event.button !== 0) return;
          event.preventDefault();
          // A snapshot: the order at the moment the drag starts. It never
          // changes during the drag (only the preview does) — `targetIndex`
          // below is always relative to THIS, not to whatever the live DOM
          // looks like mid-gesture.
          const startOrder = [...selectedIds];
          const startIndex = startOrder.indexOf(id);
          const rows = [...pickList.children];
          // Centre-to-centre row spacing, including the list's flex `gap` —
          // measured, not assumed, so a density/theme change can't desync it.
          const slotHeight = rows.length > 1
            ? Math.abs(rows[1].getBoundingClientRect().top - rows[0].getBoundingClientRect().top)
            : row.getBoundingClientRect().height;
          const startClientY = event.clientY;
          let targetIndex = startIndex;
          row.dataset.dragging = "yes";

          // Auto-scroll the list when the pointer nears its top/bottom edge —
          // without this, dragging toward a row above/below the visible
          // window just runs the dragged row into the container's
          // `overflow-y: auto` clip and it disappears mid-drag, with no way
          // to reach anything outside the current scroll position. Scrolling
          // the container changes the dragged row's *unscrolled* screen
          // position, so `scrollAdjust` folds that shift back into `apply`'s
          // deltaY — otherwise the row would lag behind or jump once
          // autoscroll starts moving content under it.
          const EDGE_ZONE = 28;
          const MAX_SCROLL_SPEED = 16;
          let lastClientY = startClientY;
          let scrollAdjust = 0;
          let autoScrollFrame = null;
          const autoScrollTick = () => {
            const listRect = pickList.getBoundingClientRect();
            let speed = 0;
            if (lastClientY < listRect.top + EDGE_ZONE) {
              speed = -MAX_SCROLL_SPEED * Math.min(1, (listRect.top + EDGE_ZONE - lastClientY) / EDGE_ZONE);
            } else if (lastClientY > listRect.bottom - EDGE_ZONE) {
              speed = MAX_SCROLL_SPEED * Math.min(1, (lastClientY - (listRect.bottom - EDGE_ZONE)) / EDGE_ZONE);
            }
            if (speed) {
              const before = pickList.scrollTop;
              pickList.scrollTop = Math.max(0, Math.min(pickList.scrollHeight - pickList.clientHeight, before + speed));
              const applied = pickList.scrollTop - before;
              if (applied) { scrollAdjust += applied; apply(lastClientY); }
            }
            autoScrollFrame = requestAnimationFrame(autoScrollTick);
          };
          autoScrollFrame = requestAnimationFrame(autoScrollTick);

          const apply = (clientY) => {
            lastClientY = clientY;
            const deltaY = clientY - startClientY + scrollAdjust;
            row.style.transition = "none";
            row.style.transform = `translateY(${deltaY}px)`;
            const slots = Math.round(deltaY / slotHeight);
            targetIndex = Math.max(0, Math.min(startOrder.length - 1, startIndex + slots));
            for (const other of rows) {
              if (other === row) continue;
              const otherIndex = startOrder.indexOf(other.dataset.id);
              let shift = 0;
              if (targetIndex > startIndex && otherIndex > startIndex && otherIndex <= targetIndex) shift = -1;
              else if (targetIndex < startIndex && otherIndex < startIndex && otherIndex >= targetIndex) shift = 1;
              other.style.transition = reduceMotion ? "none" : "transform 140ms cubic-bezier(.2, .8, .2, 1)";
              other.style.transform = shift ? `translateY(${shift * slotHeight}px)` : "";
            }
          };
          apply(startClientY);
          const move = (moveEvent) => apply(moveEvent.clientY);
          const up = () => {
            window.removeEventListener("pointermove", move);
            window.removeEventListener("pointerup", up);
            if (autoScrollFrame !== null) cancelAnimationFrame(autoScrollFrame);
            if (targetIndex !== startIndex) {
              const [moved] = selectedIds.splice(startIndex, 1);
              selectedIds.splice(targetIndex, 0, moved);
            }
            // One clean rebuild commits the move, resets every inline
            // transform/transition, and reattaches fresh listeners. Skips
            // the FLIP playback: the shift preview above already left every
            // row exactly where this puts it.
            renderPicks({ animate: false });
            saveMemory();
          };
          window.addEventListener("pointermove", move);
          window.addEventListener("pointerup", up);
        });
        const remove = el("button", { type: "button", className: "reportit-remove", textContent: "×", title: t("Remove") });
        remove.addEventListener("click", () => {
          const at = selectedIds.indexOf(id);
          if (at >= 0) selectedIds.splice(at, 1);
          renderPicks();
          renderPool();
        });
        const actions=el("details",{className:"ri-actions"},[el("summary",{textContent:"⋯",ariaLabel:t("Actions")}),upBtn,downBtn,remove]);
        for(const b of [upBtn,downBtn,remove]) b.textContent=b.title;
        row.append(grip, el("span", { className: "reportit-pickrow-title", textContent: o.title, title:o.title }), el("span", { className: "reportit-pickrow-type", textContent: typeLabel(o.type) }), actions);
        pickList.append(row);
      });
      if (!selectedIds.length) pickList.append(el("p", { className: "rp-note", textContent: t("Choose objects on the left, or select all filtered results.") }));
      pickCount.textContent = pluralText(t, SECTIONS, selectedIds.length, context.i18n?.locale, { count: selectedIds.length });
      renderPropertyChips();
      updateGenerateEnabled();
      saveMemory();

      // FLIP playback for the paths that still do a plain rebuild (the
      // Move up/down buttons, ticking/unticking a pool row, Remove): every
      // row animates from where it used to be to where the rebuild put it.
      if (oldRects && !reduceMotion) {
        for (const row of pickList.children) {
          const id = row.dataset.id;
          if (!id) continue;
          const oldRect = oldRects.get(id);
          if (!oldRect) continue;
          const newRect = row.getBoundingClientRect();
          const deltaY = oldRect.top - newRect.top;
          if (Math.abs(deltaY) < 0.5) continue;
          row.style.transition = "none";
          row.style.transform = `translateY(${deltaY}px)`;
          requestAnimationFrame(() => {
            row.style.transition = "transform 180ms cubic-bezier(.2, .8, .2, 1)";
            row.style.transform = "";
          });
        }
      }
    }

    // --- generate
    preview = el("div", { className: "reportit-preview" });
    const activateLink = (event) => void activatePreviewLink(event, preview, context.ui);
    preview.addEventListener("click", activateLink);
    preview.addEventListener("auxclick", activateLink);
    const printBtn = el("button", { type: "button", className: "reportit-print", textContent: t("Print / Save as PDF") });
    const editBtn = el("button", { type: "button", className: "reportit-edit", textContent: t("Edit selection") });
    // NO-397 EXPORT-FORMATS: one row per format; HTML or DOCX add a row here.
    let exportSource = null;
    const exportBtn = el("button", { type: "button", className: "reportit-chip ri-export", textContent: t("Export") });
    exportBtn.append(icon("chevron"));
    const exportMenu = el("div", { className: "ri-document-menu ri-export-menu", popover: "auto" });
    const exportFormats = [
      { id: "pdf", label: t("PDF (print)…"), run: () => printBtn.click() },
      { id: "word", label: t("Word (.docx)"), run: () => saveExport(true) },
      { id: "markdown", label: t("Markdown (.md)"), run: () => saveExport(false) },
    ];
    exportMenu.append(...exportFormats.map((format) => {
      const item = el("button", { type: "button", className: "reportit-chip", textContent: format.label,
        onclick: () => { exportMenu.hidePopover(); format.run(); } });
      item.dataset.format = format.id;
      return item;
    }));
    exportBtn.popoverTargetElement = exportMenu;
    keepPlaced(exportMenu, () => {
      const rect = exportBtn.getBoundingClientRect();
      exportMenu.style.top = rect.bottom + 4 + "px";
      exportMenu.style.left = Math.min(rect.left, innerWidth - 220) + "px";
      exportMenu.style.right = "auto";
    });
    exportMenu.ontoggle = () => { if (exportMenu.matches(":popover-open")) exportMenu.querySelector("button")?.focus(); };
    async function saveExport(word) {
      if (!exportSource) return;
      try {
        const file = word ? await wordExportFile(exportSource.model,exportSource.uris) : markdownExportFile(exportSource.model, exportSource.uris, exportSource.model.cover?.title);
        const path = await context.ui.exportBinaryAs(file.filename, file.base64, file.mime);
        if (path && !disposed) context.ui.notice(t("Saved to {path}", { path }));
      } catch (cause) {
        if (!disposed) context.ui.notice(t("Could not export: {reason}", { reason: String(cause?.message ?? cause) }));
      }
    }
    const outline = el("nav", { className: "ri-outline", ariaLabel: t("Document outline") });
    const expand = el("button", {type:"button", className:"reportit-chip"});
    const pages = el("div", {className:"ri-pages"}, [outline, preview]);
    const previewWrap = el("div", { className: "reportit-preview-wrap", hidden: true }, [
      el("div", { className: "reportit-preview-bar" }, [editBtn, el("p", { className: "rp-note reportit-preview-note" }), expand]),
      pages,
    ]);
    function showOutline(visible) {
      outline.hidden = !visible;
      expand.textContent = visible ? t("Full width") : t("Show outline");
      expand.setAttribute("aria-expanded", String(visible));
    }
    expand.onclick = () => showOutline(outline.hidden);
    const zoomKey = "notible.reportit.previewZoom";
    const presets = [["width",t("Fit width")],["page",t("Fit page")],
      ...[50,75,100,125,150,175,200].map(n=>[String(n),n+"%"])];
    // Each mode keeps its own choice: Quick report opens at 100% as before
    // 0.10.1, Document at Fit width.
    const zoomDefaults = {quick:"100",document:"width"}, zoomChoice = {...zoomDefaults};
    let percent = 100;
    const zoomMode = () => documentMode ? "document" : "quick";
    for (const mode of Object.keys(zoomChoice)) try {
      const saved = localStorage.getItem(zoomKey+"."+mode);
      if (saved==="width" || saved==="page" || (+saved>=50 && +saved<=200)) zoomChoice[mode]=saved;
    } catch { /* Storage is optional in embedded viewers. */ }
    const control = (label,textContent,onclick)=>el("button",{type:"button",className:"reportit-chip",ariaLabel:label,title:label,textContent,onclick});
    function updateZoom() {
      if (!preview.clientWidth) return;
      const width = (preview.clientWidth-26)*25.4/210/96;
      const height = (parseFloat(getComputedStyle(preview).maxHeight)-26)*25.4/297/96;
      const choice = zoomChoice[zoomMode()];
      const zoom = choice==="width" ? width : choice==="page" ? Math.min(width,height) : +choice/100;
      percent = Math.round(100*zoom);
      scale.textContent = percent+"% · A4 ▾";
      preview.style.setProperty("--ri-zoom",String(zoom));
      for (const item of menu.children) item.setAttribute("aria-current",String(item.dataset.zoom===choice));
    }
    function chooseZoom(value) {
      const mode = zoomMode();
      zoomChoice[mode]=value;
      try { localStorage.setItem(zoomKey+"."+mode,value); } catch { /* session only */ }
      updateZoom();
    }
    const step = delta=>chooseZoom(String(Math.max(50,Math.min(200,percent+delta))));
    const menu = el("div",{className:"ri-document-menu ri-zoom-menu",popover:"auto"},presets.map(([value,label])=>{
      const item = control(label,label,()=>{menu.hidePopover();chooseZoom(value);scale.focus();});
      item.dataset.zoom = value;
      return item;
    }));
    const scale = control(t("Preview zoom"),"",()=>{});
    keepPlaced(menu,()=>{
      const rect = scale.getBoundingClientRect();
      menu.style.top = rect.bottom+4+"px";
      menu.style.right = Math.max(8,innerWidth-rect.right)+"px";
    });
    scale.popoverTargetElement = menu;
    const zoomGroup = el("div",{className:"ri-zoom"});
    expand.replaceWith(zoomGroup);
    zoomGroup.append(expand,control(t("Zoom out"),"−",()=>step(-10)),scale,
      control(t("Zoom in"),"+",()=>step(10)),menu);
    previewWrap.tabIndex=0;
    previewWrap.addEventListener("keydown",e=>{
      if (!e.ctrlKey || !["+","=","-","0"].includes(e.key)) return;
      e.preventDefault();
      e.stopPropagation();
      if (e.key==="0") chooseZoom(zoomDefaults[zoomMode()]);
      else step(e.key==="-"?-10:10);
    });
    previewWrap.addEventListener("wheel",e=>{
      if (!e.ctrlKey || !previewWrap.contains(document.activeElement)) return;
      e.preventDefault();
      e.stopPropagation();
      step(e.deltaY<0?10:-10);
    },{passive:false});
    const fit = new ResizeObserver(updateZoom);
    fit.observe(preview);
    mountedControls.push({dispose: () => fit.disconnect()});
    shell.append(previewWrap);

    const documents = documentPanel(context, pool);
    mountedControls.push(documents.settings);
    const quick = el("button", { type: "button", className: "reportit-chip", textContent: t("Quick report") });
    const mode = el("button", { type: "button", className: "reportit-chip", textContent: t("Document") });
    const required = el("span",{className:"ri-required",textContent:t("Enter a report title.")});
    // Inside the label it would join the title's name; aria-describedby still reads it.
    required.setAttribute("aria-hidden","true");
    titleInput.required = true;
    required.id="ri-required-title";
    titleInput.setAttribute("aria-describedby",required.id);
    const detailsCard = el("div",{className:"ri-card ri-quick-details"},[
      el("label",{className:"ri-field"},[
        textNode(t("Report title (required)")), titleInput, required
      ]),
      el("label",{className:"ri-field"},[textNode(t("Short description (optional)")),descInput]),
      flowSwitch, numberSwitch
    ]);
    const selection = el("div",{className:"reportit-col"},[
      el("h3",{className:"reportit-col-head"},[textNode(t("Selected notes")),pickCount]),
      el("div",{className:"ri-selection-card"},[pickList,clearBtn]),
      pickCol.firstChild,detailsCard
    ]);
    const printCard = el("div",{className:"ri-card ri-quick-details"});
    const layout = el("div",{className:"reportit-col"},[printCard,propertiesDetails]);
    const logos = el("div",{className:"reportit-col"},[coverFields,footerFields]);
    const quickNames=[t("Selection"),t("Page layout"),t("Logos & footer")];

    function quickView(i){

      // The host portals Select options outside the browser's popover layer.
      const scopes = el("div",{className:"reportit-bulkrow ri-side"},[containerMount,tagMount]);
      const heading=el("div",{className:"ri-heading"},[
        mark(i ? QUICK_ICONS[i] : "quick"),el("strong",{className:"ri-title",textContent:i ? quickNames[i] : t("Quick report")}),scopes,
        el("span",{className:"rp-note ri-sub",textContent:[t("Choose notes and arrange them in print order."),t("Page breaks, numbering and properties."),t("Cover logos and the page footer.")][i]})
      ]);
      builder.replaceChildren(heading,navigation(quickNames,i,quickView));
      if(!i) builder.append(poolCol,selection);
      else {
        const pane=i===1?layout:logos;
        pane.classList.add("ri-wide");
        builder.append(pane);
        if(i===1){propertiesDetails.open=true;printCard.append(flowSwitch,numberSwitch,coverSwitch,linkSwitch);}
      }
      if(!i) detailsCard.append(flowSwitch,numberSwitch);
      builder.append(genNote);
    }
    quickView(0);
    const back=el("button",{type:"button",className:"reportit-chip ri-back",ariaLabel:t("Back")+" · ReportIt"},[icon("back"),textNode("ReportIt")]);
    const tabs = el("div", { className: "reportit-bulkrow ri-bar" }, [back,el("div",{className:"ri-segment"},[quick,mode]),generateBtn,documents.status,documents.generate]);
    const shortcut=e=>{
      if((e.ctrlKey||e.metaKey)&&e.key.toLowerCase()==="k" && !tabs.hidden && root.isConnected){
        const field=root.querySelector(".reportit-builder:not([hidden]) .ri-nav input");
        if(field){e.preventDefault();e.stopPropagation();field.select();field.focus();}
      }
    };
    window.addEventListener("keydown",shortcut,true);
    mountedControls.push({dispose:()=>window.removeEventListener("keydown",shortcut,true)});
    builder.before(tabs, documents.panel);
    let documentMode = false, printTitle;
    const switchMode = active => {
      documentMode = active;
      quick.dataset.on = active ? "no" : "yes";
      mode.dataset.on = active ? "yes" : "no";
      quick.setAttribute("aria-pressed", String(!active));
      mode.setAttribute("aria-pressed", String(active));
      documents.panel.hidden = !active;
      builder.hidden = active;
      generateBtn.hidden=active;
      documents.status.hidden=!active;
      documents.generate.hidden=!active || !documents.hasDocument();
      if (active) { documents.showList(); documents.cover.append(coverFields); }
      else footerFields.before(coverFields);
    };
    const hostBack=container.closest(".core-plugin-view-pane")?.parentElement.querySelector(".core-back-button");
    back.onclick=()=>{
      if (!previewWrap.hidden) return exitPreview();
      if(hostBack) hostBack.click();
      else if(documentMode && documents.hasDocument()) documents.back();
      else {switchMode(false);quickView(0);}
    };
    quick.onclick = () => exitPreview(false);
    mode.onclick = () => exitPreview(true);
    switchMode(false);
    const exitPreview = (active = documentMode) => {
      if (!previewWrap.hidden) {
        documents.panel.before(tabs);
        printBtn.remove();
        exportBtn.remove();
        exportMenu.remove();
      }
      previewWrap.hidden = true;
      tabs.hidden = false;
      switchMode(active);
      documents.panel.append(documents.diagnostics);
    };
    editBtn.addEventListener("click", () => exitPreview());
    // Core's global Back button unwinds *section* history, which never
    // changes while inside this view — without this guard, Back on the
    // generated-report screen jumps straight past the builder to whatever
    // was open before ReportIt. Only consume Back while the preview is
    // actually showing; otherwise fall through to Core's own history.
    window.dispatchEvent(new CustomEvent("notible:plugin-back-guard", {
      detail: { handler: () => { if (previewWrap.hidden) return false; exitPreview(); return true; } },
    }));

    printBtn.addEventListener("click", () => {
      if (!preview.firstChild || printHost) return;
      if (typeof window.print !== "function") { context.ui.notice(t("Printing is not available in this host.")); return; }
      // Chromium's Save-as-PDF names the file after `document.title` — point it
      // at the report title for this print, restore afterwards.
      savedDocTitle = document.title;
      document.title = printTitle || t("Report");
      // Reparent the document out of every overflow/clip ancestor so the print
      // engine can paginate it, print, and put it back on afterprint.
      printHost = el("div", { id: "rp-print-host" });
      if (preview.dataset.links==="false") {
        for (const link of preview.querySelectorAll(".rp-toc-entry[href]")) {
          link.dataset.printHref = link.getAttribute("href");
          link.removeAttribute("href");
        }
      }
      printHost.append(preview.firstChild);
      document.body.append(printHost);
      requestAnimationFrame(() => { window.print(); });
    });

    const buildPreview = async () => {
      if (builder.inert || (!documentMode && (!selectedIds.length || !titleInput.value.trim()))) return;
      documents.panel.inert = tabs.inert = true;
      const status = documentMode ? documents.status : genNote;
      generateBtn.disabled = true;
      builder.inert = true;
      status.textContent = t("Building the report…");
      try {
      let documentResult;
      if (documentMode) {
        const fresh = await context.data.objects.query({ limit: 5000 });
        if (disposed) return;
        documentResult = await documents.build(fresh, coverLogos);
        if (!documentResult?.model) { status.textContent = ""; return; }
      }
      const asTable = taskTable.checked ? selectedIds.filter((id) => ["task", "issue"].includes(byId.get(id)?.type)) : [];
      const sections = documentResult?.model.sections ?? selectedIds.flatMap((id) => {
        const o = byId.get(id);
        if (asTable.includes(id)) {
          // One table in place of the first task; the others leave their own pages.
          if (id !== asTable[0]) return [];
          return [{ title: t("Tasks and issues"), type: "", blocks: normalizeHeadings(renderMarkdown(taskTableMarkdown(asTable.map((taskId) => byId.get(taskId)), propertyValuesById))), properties: [] }];
        }
        const values = propertyValuesById.get(id) ?? {};
        const properties = propertyCatalog
          .filter((p) => selectedPropKeys.has(p.key) && values[p.key] !== undefined)
          .map((p) => ({ label: p.label, value: String(values[p.key]) }));
        return [{ title: o.title, type: showType.checked ? typeLabel(o.type) : "", blocks: normalizeHeadings(renderMarkdown(tiptapToMarkdown(o.content), true)), properties }];
      });
      const refs = [...new Set(sections.flatMap((s) => mediaRefsIn(s.blocks)))];
      const total = refs.length;
      let result = { uris: new Map(), missing: 0, budgetHit: false };
      if (total) {
        status.textContent = t("Loading images {done}/{count}…", { done: 0, count: total });
        result = await loadImages(
          context,
          refs,
          (done, count) => { if (!disposed) status.textContent = t("Loading images {done}/{count}…", { done, count }); },
          () => !disposed,
        );
      }
      if (disposed) return;
      await drawDiagrams(context, sections, result.uris);
      if (disposed) return;

      const model = documentResult?.model ?? reportModel({
        continuous: pageFlow === "continuous",
        title: titleInput.value,
        description: descInput.value,
        dateText: formatDate(new Date()),
        sections,
        footer: { note: footerNoteInput.value, logoUri: footerLogoUri, align: footerAlignValue, pageNumbers: numberPages },
        coverLogos,
      });
      if (!documentMode) model.coverEnabled = quickCover;
      preview.dataset.links = String(documentMode ? model.pdfLinks !== false : quickLinks);
      const documentPages = await renderReport(model, result.uris, root);
      if (disposed) return;
      exportSource = { model, uris: result.uris };
      preview.replaceChildren(documentPages);
      preview.scrollTop = 0;

      const noteParts = [pluralText(t, A4_PAGES, documentPages.children.length, context.i18n?.locale, { count: documentPages.children.length })];
      if (result.missing) noteParts.push(t("{missing} of {total} images could not be included", { missing: result.missing, total }));
      if (result.budgetHit) noteParts.push(t("the report is over the image budget"));
      if (result.missing && !result.budgetHit) noteParts.push(t("check “Let plugins read pasted images” in Settings → Plugins → Access"));
      previewWrap.querySelector(".reportit-preview-note").textContent = noteParts.join(" · ");
      previewWrap.querySelector(".reportit-preview-note").hidden = noteParts.length === 0;

      printBtn.hidden = typeof window.print !== "function";
      if (!printBtn.hidden) { /* keep */ } else {
        previewWrap.querySelector(".reportit-preview-note").textContent = t("Printing is not available in this host — this is the on-screen preview only.");
        previewWrap.querySelector(".reportit-preview-note").hidden = false;
      }

      printTitle = model.cover.title;
      preview.style.removeProperty("--ri-zoom");
      outline.replaceChildren();
      if (model.sections.length) {
        outline.append(el("h3", {className:"reportit-col-head", textContent:t("Document outline")}));
        model.sections.forEach((section, index) => {
          const number = section.number ?? String(index + 1);
          const title = section.number && section.title.startsWith(number + " ") ? section.title.slice(number.length + 1) : section.title;
          const jump = el("button", {type:"button", className:"reportit-chip", title:section.title,
            onclick: () => {
              outline.querySelector("[aria-current]")?.removeAttribute("aria-current");
              jump.setAttribute("aria-current","true");
              preview.querySelector("#rp-section-" + index)?.scrollIntoView({block:"start"});
            }}, [el("span",{textContent:number}),el("span",{textContent:title})]);
          if (!index) jump.setAttribute("aria-current","true");
          jump.style.paddingInlineStart = 10 + Math.min(6, (section.depth || 1) - 1) * 12 + "px";
          outline.append(jump);
        });
      }
      expand.hidden = !model.sections.length;
      showOutline(documentMode && !expand.hidden && shell.clientWidth >= 820);
      if (documentMode) pages.before(documents.diagnostics);
      documents.panel.hidden = builder.hidden = true;
      generateBtn.hidden = documents.status.hidden = documents.generate.hidden = true;
      tabs.append(exportBtn, exportMenu, printBtn);
      previewWrap.prepend(tabs);
      previewWrap.hidden = false;
      updateZoom();
      previewWrap.focus({preventScroll:true});
      status.textContent = "";
      } catch (cause) {
        if (!disposed) status.textContent = t("Could not prepare the report: {reason}", { reason: String(cause?.message ?? cause) });
      } finally {
        if (!disposed) { builder.inert = tabs.inert = documents.panel.inert = false; updateGenerateEnabled(); }
      }
    };
    generateBtn.addEventListener("click", buildPreview);
    documents.generate.addEventListener("click", buildPreview);

    renderPool();
    renderPicks();
  })();

  return {
    dispose: () => {
      disposed = true;
      window.removeEventListener("afterprint", onAfterPrint);
      restorePrint();
      window.dispatchEvent(new CustomEvent("notible:plugin-back-guard", { detail: { handler: null } }));
      for (const control of mountedControls) control.dispose();
      root.remove();
    },
  };
}

// ------------------------------------------------------------------------- CSS
//
// The builder chrome paints from --notible-* tokens like every other plugin
// surface. The DOCUMENT (`.rp-doc`) is a fixed light page — black on white,
// serif body, sans headings — so its colour literals are intentional:
// plugin-css-token-check exempts a `.rp-doc` scope for this plugin.
const styles = `
.reportit { color: var(--notible-text); font-size: 13px; }
.reportit [hidden] { display: none !important; }
.reportit-measure { position: fixed; left: -10000px; top: 0; visibility: hidden; width: 210mm; pointer-events: none; }
.reportit-builder .reportit-bulkrow { flex-wrap: wrap; }
.reportit-settings { grid-column: 1 / -1; min-width: 0; border-top: 1px solid var(--notible-border); padding-top: 14px; }
.reportit-settings summary { cursor: pointer; font-weight: 600; }
.reportit-settings .reportit-col { gap: 12px; }
.reportit-settings-body { margin-top: 14px; }
.reportit-settings-card { padding: 14px; border: 1px solid var(--notible-border); border-radius: 9px; }
.reportit-settings-grid { display: grid; grid-template-columns: repeat(auto-fit,minmax(min(158px,100%),1fr)); gap: 10px; align-items: start; }
.reportit-field-row { padding-top: 12px; border-top: 1px solid var(--notible-border); }
.reportit-setting { display: flex; flex-direction: column; min-width: 0; gap: 5px; font-size: 12px; }
.reportit-setting > span { color: var(--notible-muted); }
.reportit-setting-error { margin: 0; font-size: 12px; color: var(--notible-danger, var(--notible-text)); overflow-wrap: anywhere; }
.reportit-setting-error:empty { display: none; }
.reportit-settings pre { margin: 0; padding: 10px; background: var(--notible-surface); border: 1px solid var(--notible-border); border-radius: 6px; white-space: pre-wrap; overflow-wrap: anywhere; user-select: text; }
.reportit-settings .reportit-bulkrow { align-items: center; }
.reportit-settings button { overflow-wrap: anywhere; }
.reportit-settings button:disabled { opacity: .5; cursor: default; }
.reportit-doc-list { display: grid; gap: 6px; max-height: 36vh; overflow: auto; }
.reportit-doc-list button { text-align: left; overflow-wrap: anywhere; padding: 9px 12px; }
.reportit-doc-help pre { user-select: text; white-space: pre-wrap; overflow-wrap: anywhere; background: var(--notible-surface); padding: 12px; border-radius: 7px; }
.reportit-diagnostics { max-height: 22vh; overflow: auto; }
.reportit-diagnostics button { text-align: left; }
.reportit-shell { display: flex; flex-direction: column; gap: 12px; min-width: 0; }
.rp-note { margin: 0; color: var(--notible-muted); font-size: 12px; line-height: 1.5; }

.ri-docs.reportit-builder { grid-template-columns: minmax(210px, 1fr) minmax(260px, 1.35fr) minmax(200px, 1fr); gap: 16px; }
.ri-docs .ri-scroll { max-height: 53vh; overflow: auto; padding: 3px; }
.ri-docs .ri-note, .ri-docs .ri-entry { border: 1px solid var(--notible-border); padding: 9px; border-radius: 9px; cursor: grab; touch-action: none; overflow-wrap: anywhere; }
.ri-docs input { flex: 1; min-width: 0; }
.ri-docs .ri-note:hover, .ri-docs .ri-entry:hover { background: var(--notible-surface); }
.ri-docs [aria-grabbed=true] { opacity: .6; }
.ri-docs [data-excluded=yes] { opacity: .52; }
.ri-docs [data-empty=yes] { color: var(--notible-warning); border-color: currentColor; }
.ri-docs .ri-sample { overflow: auto; max-height: 230px; padding: 8px; overflow-wrap: anywhere; }
.ri-docs .ri-sample table { color: inherit; }
.ri-docs .ri-sample img { max-width: 100%; }
.ri-docs .ri-scroll { position:relative; --ri-step:22px; }
.ri-docs .ri-floating, .ri-docs .ri-drop { position:fixed; z-index:100; pointer-events:none; }
.ri-docs .ri-floating { box-sizing:border-box; background:var(--notible-surface); box-shadow:0 6px 20px #0003; opacity:.85; }
.ri-docs .ri-drop { border-top:2px solid var(--notible-accent); color:var(--notible-text); font-weight:bold; text-shadow:0 0 3px var(--notible-surface); }
.ri-docs .ri-drop span { position:absolute; top:-11px; background:var(--notible-surface); border:1px solid var(--notible-accent); padding:1px 6px; border-radius:6px; white-space:nowrap; }
.ri-docs .ri-scroll [aria-grabbed=true] { opacity:.4; }
@media (prefers-reduced-motion:no-preference) { .ri-docs .ri-entry { transition:translate .13s ease; } }
.ri-docs [data-missing=yes], .ri-docs [data-missing=yes] .rp-note { color: var(--notible-danger); border-color: currentColor; }
.ri-docs details summary { cursor: pointer; font-size: 12px; }
.ri-docs .reportit-chip { white-space: normal; overflow-wrap: anywhere; }
.ri-docs .ri-rule-menu > .reportit-typechips { margin: 2px 0 8px; }
.ri-docs .ri-rule-group { margin: 8px 0 4px; font-size: 11px; font-weight: 600; color: var(--notible-muted); }
@media (max-width: 1050px) { .ri-docs.reportit-builder { grid-template-columns: minmax(0,1fr) minmax(0,1fr); } }
@media (max-width: 680px) { .ri-docs.reportit-builder { grid-template-columns: minmax(0,1fr); } }
.reportit-builder { display: grid; grid-template-columns: 1fr 1fr; gap: 28px; align-items: start; min-height: 0; }
@media (max-width: 900px) { .reportit-builder { grid-template-columns: 1fr; } }
.reportit-col { display: flex; flex-direction: column; gap: 8px; min-width: 0; }
.reportit-col-head { margin: 0 0 4px; font-size: 14px; font-weight: 600; color: var(--notible-text); }
.reportit-selection-head { margin-top: 12px; }
.reportit-select-all, .reportit-option { display: flex; align-items: center; gap: 8px; font-size: 12px; cursor: pointer; }
.reportit-select-all { padding: 10px 6px 6px; border-bottom: 1px solid var(--notible-border); }
.reportit-type-filter { font-size: 12px; }
.reportit-type-filter summary { cursor: pointer; padding: 8px 0; color: var(--notible-muted); }
.reportit-type-filter { flex-basis: 100%; }
.reportit input[type="checkbox"] { accent-color: var(--notible-accent); width: 15px; height: 15px; flex: none; }
.reportit button:focus-visible, .reportit input:focus-visible, .reportit select:focus-visible, .reportit summary:focus-visible { outline: 2px solid var(--notible-accent); outline-offset: 2px; }
.reportit-count { margin-left: 6px; color: var(--notible-faint); font-weight: 500; }
.reportit-count:empty { display: none; }
.reportit-bulkrow { display: flex; gap: 8px; }
.reportit-bulk { border: 1px solid var(--notible-border); border-radius: 7px; background: transparent; color: var(--notible-muted); font: inherit; font-size: 12px; padding: 4px 10px; cursor: pointer; }
.reportit-bulk:hover:not(:disabled) { background: var(--notible-hover); }
.reportit-bulk:disabled { opacity: .45; cursor: default; }
/* Hidden at rest so the row reads as just the drag grip; revealed on hover
   or once a control inside the row has focus, so Tab still reaches (and
   shows) these for keyboard/screen-reader users who cannot drag. The
   :disabled rule comes last so it still wins over the reveal — a disabled
   arrow at either end of the list stays visibly dim rather than snapping to
   full strength just because the row is hovered. */
.reportit-move { flex: none; border: 0; background: none; color: var(--notible-muted); cursor: pointer; font-size: 10px; line-height: 1; padding: 2px 3px; opacity: 0; transition: opacity 120ms ease; }
.reportit-pickrow:hover .reportit-move,
.reportit-pickrow:focus-within .reportit-move { opacity: 1; }
.reportit-move:disabled { opacity: .3; cursor: default; }
.ri-results { min-width:0; border:1px solid var(--notible-border); border-radius:12px; overflow:hidden; }
.reportit-shell .ri-results .reportit-list { border:0; border-radius:0; }
.reportit-filters { display:flex; align-items:center; gap:8px; padding:6px 10px 6px 16px; border-bottom:1px solid var(--notible-border); color:var(--notible-muted); }
.reportit-filters:focus-within { box-shadow:inset 0 -2px var(--notible-accent); }
.reportit-filters input.reportit-search { flex:1; border:0; background:transparent; padding:0 4px; font-size:14px; outline:none; }
.reportit-filters .ri-filter-button { display:grid; place-items:center; width:34px; height:34px; border:0; border-radius:7px; color:inherit; background:transparent; cursor:pointer; }
.ri-filter-button:hover, .ri-filter-button.ri-active, .reportit-filters:has(:popover-open) .ri-filter-button { background:var(--notible-hover); color:var(--notible-accent); }
.ri-search-menu { position:fixed; inset:auto; margin:0; box-sizing:border-box; width:min(300px,90vw); padding:14px; border:1px solid var(--notible-border); border-radius:12px; background:var(--notible-raised,var(--notible-surface)); color:var(--notible-text); box-shadow:0 10px 32px #0002; }
.ri-search-menu:popover-open { display:grid; gap:12px; }
.ri-search-menu .reportit-select-all { border:0; border-top:1px solid var(--notible-border); font-size:14px; padding:12px 0 0; }
.reportit-typechips { display: flex; flex-wrap: wrap; gap: 6px; }
.reportit-chip { border: 1px solid var(--notible-border); border-radius: 7px; background: transparent; color: var(--notible-muted); font: inherit; font-size: 12px; padding: 3px 9px; cursor: pointer; }
.reportit-chip:hover { border-color: var(--notible-accent); color: var(--notible-text); }
.reportit-chip[data-on="yes"] { border-color: var(--notible-accent); background: var(--notible-selected); color: var(--notible-accent); }
.reportit-search, .reportit-title-input, .reportit-desc-input { min-width: 0; border: 1px solid var(--notible-border); border-radius: 7px; background: var(--notible-surface); color: var(--notible-text); font: inherit; font-size: 12px; padding: 6px 9px; }
.reportit-desc-input { resize: vertical; }
.reportit-search { flex: 1 0 100%; box-sizing: border-box; height: 36px; }
/* Container / tag filters and the footer-alignment control are the host's
   themed Select (context.ui.mountSelect), not a native select — this
   wrapper just sizes the mount point, the control paints itself. */
.reportit-select-mount { min-width: 140px; }

.reportit-title-input { min-height: 36px; box-sizing: border-box; }
.reportit-list { display: flex; flex-direction: column; gap: 2px; max-height: 46vh; overflow-y: auto; border: 1px solid var(--notible-border-subtle, var(--notible-border)); border-radius: 8px; padding: 4px; }
.reportit-poolrow { display: flex; align-items: center; gap: 8px; padding: 9px 6px; border-radius: 6px; cursor: pointer; }
.reportit-poolrow:hover { background: var(--notible-hover); }
.reportit-poolrow-title { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.reportit-poolrow-type, .reportit-pickrow-type { flex: none; color: var(--notible-faint); font-size: 11px; }
.reportit-pickrow { display: flex; align-items: center; gap: 8px; padding: 9px 6px; border-radius: 6px; background: transparent; }
.reportit-pickrow:hover { background: var(--notible-hover); }
/* The lifted card the pointer is carrying — opaque and raised, not dimmed,
   since it is now following the cursor rather than sitting in place while a
   drop target is marked elsewhere (the old design). */
.reportit-pickrow[data-dragging="yes"] { position: relative; z-index: 5; background: var(--notible-surface); box-shadow: 0 8px 20px rgba(0, 0, 0, .18); cursor: grabbing; }
.reportit-pickrow-title { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.reportit-grip { flex: none; border: 0; background: none; color: var(--notible-muted); cursor: grab; font-size: 13px; padding: 2px 4px; }
.reportit-remove { flex: none; border: 0; background: none; color: var(--notible-faint); cursor: pointer; font-size: 14px; padding: 2px 6px; }
.reportit-remove:hover { color: var(--notible-danger); }
.reportit-generate, .reportit-print { align-self: flex-start; border: 1px solid var(--notible-accent); border-radius: 7px; background: var(--notible-accent); color: var(--notible-on-accent); font: inherit; font-weight: 600; font-size: 12px; padding: 6px 14px; cursor: pointer; }
.reportit-generate:disabled { opacity: .5; cursor: default; }
.reportit-edit { border: 1px solid var(--notible-border); border-radius: 7px; background: transparent; color: var(--notible-muted); font: inherit; font-size: 12px; padding: 6px 12px; cursor: pointer; }
.reportit-footer-fields { display: flex; flex-direction: column; gap: 6px; margin-top: 2px; border-top: 1px solid var(--notible-border-subtle, var(--notible-border)); padding-top: 8px; }
.reportit-logo-row { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.reportit-logo-status { font-size: 11px; color: var(--notible-muted); }
.reportit-logo-preview { max-height: 26px; max-width: 90px; object-fit: contain; border: 1px solid var(--notible-border-subtle, var(--notible-border)); border-radius: 4px; }
.reportit-preview-wrap { display: flex; flex-direction: column; gap: 10px; min-width: 0; }
.ri-zoom { display:flex; gap:4px; align-items:center; }
.ri-bar .ri-export { display:inline-flex; align-items:center; gap:4px; }
.ri-bar .ri-export svg { width:14px; height:14px; }
.ri-export-menu { width:200px; }
.ri-document-menu.ri-export-menu button.reportit-chip:last-child { color:inherit; }
.ri-zoom .ri-document-menu { width:150px; max-height:50vh; overflow:auto; }
.ri-zoom .ri-document-menu button.reportit-chip:last-child { color:inherit; }
.ri-zoom-menu button.reportit-chip[aria-current=true] { color:var(--notible-accent); font-weight:600; }
.ri-zoom-menu button.reportit-chip[aria-current=true]::after { content:"✓"; margin-left:auto; }
.ri-zoom-menu button.reportit-chip { display:flex; }
.reportit-preview-bar { display: flex; flex-wrap: wrap; gap: 10px; align-items: center; }
.ri-pages { display: flex; min-width: 0; gap: 14px; }
.ri-pages .reportit-preview { flex: 1; min-width: 0; }
.ri-pages .rp-doc { zoom: var(--ri-zoom, 1); }
.ri-outline { flex: 0 0 min(28%, 300px); max-height: 72vh; overflow: auto; display: flex; flex-direction: column; gap: 6px; }
.ri-outline .reportit-chip { text-align: left; white-space: normal; overflow-wrap: anywhere; flex-shrink: 0; }

/* NO-390 direction A, sized as Notible Settings (NO-297): 14px rows, 228px nav,
   26px titles with an outlined icon box, outlined cards (radius 12) with hairlines. */
.reportit { --ri-fill: color-mix(in srgb, var(--notible-text) 7%, var(--notible-background)); }
.reportit-shell { container-type:inline-size; gap:24px; font-size:14px; }
.reportit-shell .reportit-builder, .ri-docs.reportit-builder {
  grid-template-columns:228px minmax(0,1fr) minmax(0,1.15fr); gap:24px 32px;
}
.ri-docs.ri-library { grid-template-columns:minmax(0,3fr) minmax(0,2fr); }
.ri-library > .reportit-col:first-child button { text-align:left; font-size:15px; min-height:46px; color:inherit; }
.reportit-builder > .rp-note,.reportit-builder > .reportit-diagnostics { grid-column:1/-1; }
.ri-wide { grid-column:2/-1; }
.reportit-shell .reportit-col-head { margin:0 0 10px; font-size:15px; font-weight:650; color:var(--notible-text); }
.reportit-shell .reportit-col-head .reportit-count { margin-left:8px; font-size:13px; font-weight:500; color:var(--notible-muted); }

/* Top bar: back, segmented mode, status, one primary action. */
.ri-bar { display:flex; align-items:center; gap:12px; flex-wrap:wrap; border-bottom:1px solid var(--notible-border); padding-bottom:16px; }
.ri-bar .reportit-chip { border-color:transparent; min-height:36px; font-size:14px; font-weight:600; color:var(--notible-text); }
.ri-back { display:inline-flex; align-items:center; gap:8px; padding:0 10px; white-space:nowrap; }
.reportit .ri-back svg { width:18px; height:18px; }
.ri-back:hover { background:var(--notible-hover); }
.ri-segment { display:flex; gap:2px; padding:4px; border-radius:10px; background:var(--ri-fill); margin-right:auto; }
.ri-bar .ri-segment .reportit-chip { min-height:32px; padding:0 14px; border:0; border-radius:7px; color:var(--notible-muted); }
.ri-bar .ri-segment .reportit-chip:hover { color:var(--notible-text); }
.ri-bar .ri-segment .reportit-chip[aria-pressed=true] { background:var(--notible-background); color:var(--notible-text); box-shadow:0 1px 3px rgba(0,0,0,.14),0 0 0 1px var(--notible-border-subtle); }
.ri-bar .reportit-generate { min-height:36px; padding:0 16px; border-radius:8px; font-size:14px; align-self:center; }
.ri-bar > .rp-note { font-size:13px; }

/* Title: outlined icon box, 26px title, breadcrumb under it, picker on the right. */
.ri-heading { display:grid; grid-column:1/-1; grid-template-columns:44px minmax(0,1fr) auto; grid-template-areas:"mark title side" "mark sub side"; align-items:center; gap:2px 14px; margin-bottom:4px; }
.ri-mark { grid-area:mark; display:grid; place-items:center; width:44px; height:44px; box-sizing:border-box; border:1px solid var(--notible-border); border-radius:11px; color:var(--notible-accent); }
.ri-mark svg { width:20px; height:20px; }
.reportit svg.ri-icon { width:16px; height:16px; fill:none; stroke:currentColor; stroke-width:1.7; stroke-linecap:round; stroke-linejoin:round; flex:none; }
.ri-heading .ri-title { grid-area:title; min-width:0; margin:0; font-size:26px; font-weight:700; letter-spacing:-.02em; line-height:1.2; color:var(--notible-text); overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
.ri-heading input.ri-title { box-sizing:border-box; width:100%; min-height:0; margin-left:-7px; padding:0 6px; border:1px solid transparent; border-radius:8px; background:transparent; font:inherit; font-size:26px; font-weight:700; }
.ri-heading input.ri-title:hover { border-color:var(--notible-border); }
.ri-heading input.ri-title:focus { border-color:var(--notible-accent); outline:none; }
.ri-heading .ri-sub { grid-area:sub; font-size:13px; white-space:nowrap; overflow:hidden; text-overflow:ellipsis; }
.ri-heading .ri-side { grid-area:side; display:flex; align-items:center; gap:6px; }
.ri-heading .ri-side.reportit-select-mount { min-width:180px; }
.ri-picker { display:inline-flex; align-items:center; gap:10px; }
.ri-heading .ri-picker.reportit-chip, .ri-pill { border:0; border-radius:8px; background:var(--ri-fill); color:var(--notible-text); font-weight:600; }
.ri-heading .ri-picker.reportit-chip { min-height:36px; padding:0 12px 0 14px; font-size:14px; }
.ri-heading .ri-picker:hover { background:var(--notible-hover); }
.ri-picker svg { width:16px; height:16px; color:var(--notible-muted); }
.ri-manage > button.reportit-chip { width:36px; height:36px; padding:0; background:transparent; border:0; }
.ri-document-menu { position:fixed; inset:auto; margin:0; width:205px; padding:5px; background:var(--notible-raised,var(--notible-surface)); color:var(--notible-text); border:1px solid var(--notible-border); border-radius:10px; box-shadow:0 10px 32px #0002; }
.ri-document-menu:popover-open { display:grid; }
.ri-document-menu .rp-note { padding:8px; white-space:normal; }
.ri-document-menu button.reportit-chip { border:0; background:transparent; text-align:left; justify-content:start; padding:8px 12px; }
.ri-document-menu button.reportit-chip:hover, .ri-document-menu button.reportit-chip:focus-visible { background:var(--notible-hover); }
.ri-document-menu button.reportit-chip:last-child { color:var(--notible-danger); }
.ri-hidden-summary { overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }

/* Side nav, as Settings: Find a setting with its Ctrl K hint, icon + name, active outlined. */
.ri-nav { display:flex; flex-direction:column; gap:2px; min-width:0; }
.ri-find { position:relative; margin-bottom:12px; }
.ri-find svg { position:absolute; left:12px; top:50%; width:15px; height:15px; transform:translateY(-50%); color:var(--notible-muted); }
.ri-find input.reportit-search { display:block; box-sizing:border-box; width:100%; height:38px; padding:6px 58px 6px 34px; border:1px solid var(--notible-border); border-radius:9px; background:transparent; font-size:13.5px; }
.ri-find input.reportit-search:focus { border-color:var(--notible-accent); outline:none; }
.ri-find kbd { position:absolute; right:9px; top:50%; transform:translateY(-50%); padding:1px 6px; border:1px solid var(--notible-border); border-radius:5px; color:var(--notible-muted); font:inherit; font-size:11px; font-weight:600; pointer-events:none; }
.ri-find input:not(:placeholder-shown) ~ kbd { display:none; }
.ri-nav .reportit-chip { display:grid; grid-template-columns:18px minmax(0,1fr); gap:12px; align-items:center; min-height:38px; padding:7px 12px; border:1px solid transparent; border-radius:8px; background:transparent; color:var(--notible-text); font-size:14px; font-weight:500; text-align:left; white-space:nowrap; overflow:hidden; text-overflow:ellipsis; }
.ri-nav .reportit-chip svg { width:17px; height:17px; color:var(--notible-muted); }
.ri-nav .reportit-chip:hover:not([aria-current=true]) { border-color:transparent; background:var(--notible-hover); }
.ri-nav .reportit-chip[aria-current=true] { border-color:var(--notible-border); font-weight:650; }
.ri-nav .reportit-chip[aria-current=true] svg { color:var(--notible-accent); }

/* Cards: outlined, radius 12, hairlines between rows. */
.ri-docs .ri-scroll, .ri-output, .ri-card, .reportit-shell .reportit-list { box-sizing:border-box; min-width:0; padding:0; gap:0; border:1px solid var(--notible-border); border-radius:12px; background:transparent; }
.ri-output, .ri-card { overflow:hidden; }
.ri-docs .ri-entry, .ri-docs .ri-note, .reportit-shell .reportit-poolrow, .reportit-shell .reportit-pickrow, .ri-output > *, .ri-card > * {
  box-sizing:border-box; flex-shrink:0; min-height:48px; margin:0; padding:7px 16px; border:0; border-radius:0; border-bottom:1px solid var(--notible-border-subtle); font-size:14px;
}
.ri-docs .ri-scroll > :last-child, .ri-output > :last-child, .ri-card > :last-child, .reportit-shell .reportit-list > :last-child { border-bottom:0; }
.ri-docs .ri-note:hover, .ri-docs .ri-entry:hover { background:var(--notible-hover); }

/* Notes beside the outline. */
.ri-docs .ri-note { display:flex; flex-wrap:nowrap; align-items:center; gap:10px; }
.ri-docs .ri-note > small { max-width:32%; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; color:var(--notible-muted); }
.ri-docs .ri-note.ri-used > svg { color:var(--notible-accent); }
.ri-docs .ri-note strong { min-width:0; flex:1; font-weight:500; }
.ri-heading .rp-note, .ri-entry strong, .ri-note strong { white-space:nowrap; text-overflow:ellipsis; overflow:hidden; }
.ri-docs .ri-note > button { display:grid; place-items:center; flex:none; width:30px; height:30px; padding:0; border:0; border-radius:7px; background:transparent; color:var(--notible-muted); font-size:17px; }
.ri-docs .ri-note > button:hover { background:var(--notible-active); color:var(--notible-text); }
.ri-note.ri-used strong, .ri-docs .ri-note.ri-used > button { color:var(--notible-accent); }
.ri-docs .reportit-col:has(> .ri-scroll) > .reportit-bulkrow { flex-wrap:nowrap; align-items:center; }
.ri-docs .reportit-col:has(> .ri-scroll) > .reportit-bulkrow > input { height:38px; box-sizing:border-box; border-radius:9px; font-size:13.5px; padding:6px 12px; background:transparent; }
.ri-docs .reportit-col:has(> .ri-scroll) > .reportit-bulkrow > details { flex:none; }
.ri-docs .reportit-col:has(> .ri-scroll) > .reportit-bulkrow > details[open] { flex:1 0 100%; }
.ri-docs .reportit-col:has(> .ri-scroll) > .reportit-bulkrow:has(details[open]) { flex-wrap:wrap; }
.ri-docs .reportit-col:has(> .ri-scroll) > .reportit-bulkrow > details > summary { list-style:none; display:flex; align-items:center; height:38px; box-sizing:border-box; padding:0 12px; border:1px solid var(--notible-border); border-radius:9px; color:var(--notible-muted); font-size:13px; font-weight:600; }

/* Outline rows: grip, number and title on one line; the ⋯ menu at the end. */
.ri-docs .ri-entry { padding-inline-start:calc(12px + var(--ri-depth, 0) * 22px); }
.ri-docs .ri-entry > .reportit-bulkrow { flex-wrap:nowrap; align-items:center; gap:10px; min-height:32px; }
.ri-grip { flex:none; width:12px; color:var(--notible-faint); cursor:grab; font-size:13px; line-height:1; }
.ri-docs .ri-entry .ri-num { flex:none; min-width:26px; max-width:40%; font-size:14px; line-height:1.4; color:var(--notible-muted); font-variant-numeric:tabular-nums; white-space:nowrap; overflow:hidden; text-overflow:ellipsis; }
.ri-docs .ri-entry > .reportit-bulkrow > strong { min-width:0; font-weight:500; line-height:1.4; }
.ri-docs .ri-entry > .reportit-bulkrow > input { flex:1; min-width:0; min-height:0; height:30px; box-sizing:border-box; margin-left:-7px; padding:0 6px; border:1px solid transparent; border-radius:7px; background:transparent; color:var(--notible-text); font:inherit; font-size:14px; line-height:1.4; }
.ri-docs .ri-entry > .reportit-bulkrow > input:hover { border-color:var(--notible-border); }
.ri-docs .ri-entry > .reportit-bulkrow > input:focus { border-color:var(--notible-accent); outline:none; }
.ri-docs .ri-chapter .ri-num, .ri-docs .ri-chapter > .reportit-bulkrow > input, .ri-docs .ri-chapter > .reportit-bulkrow > strong { font-weight:650; color:var(--notible-text); }
.ri-docs .ri-entry > .rp-note { padding-left:48px; }
.ri-docs .ri-scroll > .rp-note { padding:6px 16px; font-size:12px; color:var(--notible-faint); border-bottom:1px solid var(--notible-border-subtle); }
.ri-entry .ri-actions, .reportit-pickrow .ri-actions { margin-left:auto; }
.ri-actions summary { list-style:none; display:grid; place-items:center; width:30px; height:30px; border-radius:7px; color:var(--notible-muted); cursor:pointer; }
.ri-actions summary:hover { background:var(--notible-active); color:var(--notible-text); }
.ri-actions > .reportit-bulkrow, .ri-actions[open] { display:flex; flex-wrap:wrap; gap:6px; }
.ri-actions[open] { flex-basis:100%; justify-content:flex-end; padding-bottom:6px; }
.ri-actions[open] summary { margin-left:auto; }
.ri-entry:has(.ri-actions[open]) > .reportit-bulkrow, .reportit-pickrow:has(details[open]) { flex-wrap:wrap; }
.ri-actions button.reportit-move, .ri-actions button.reportit-remove { font-size:13px; padding:6px 10px; color:inherit; opacity:1; }
.ri-actions button:disabled { opacity:.4; }
.ri-add-row { display:flex; align-items:center; width:100%; min-height:48px; padding:0 16px; border:0; background:transparent; color:var(--notible-accent); font:inherit; font-size:14px; font-weight:500; text-align:left; cursor:pointer; }
.ri-add-row:hover { background:var(--notible-hover); }
.ri-add-row.ri-danger { color:var(--notible-danger); }

/* Output: label left, control right. */
.ri-output > *, .ri-card > .reportit-bulkrow { display:flex; flex-direction:row; flex-wrap:nowrap; align-items:center; justify-content:space-between; gap:12px; }
.ri-select-row > .rp-note { font-size:14px; color:var(--notible-text); }
.ri-select-row > input { flex:0 1 220px; min-width:0; height:34px; box-sizing:border-box; border-radius:8px; font-size:14px; }
.ri-output .reportit-select-mount, .ri-card .reportit-select-mount { min-width:120px; max-width:60%; }
.ri-link-row { width:100%; background:transparent; color:var(--notible-text); font:inherit; text-align:left; cursor:pointer; }
.ri-link-row:hover, .ri-output > .ri-switch:hover { background:var(--notible-hover); }
.ri-pill { display:inline-flex; align-items:center; gap:6px; max-width:60%; min-height:32px; box-sizing:border-box; padding:0 8px 0 12px; font-size:13.5px; white-space:nowrap; overflow:hidden; text-overflow:ellipsis; }
.ri-pill svg { width:15px; height:15px; color:var(--notible-muted); }

/* Switch rows: the whole row is the button; the switch is drawn after the label. */
.reportit-shell .ri-switch.reportit-chip, .reportit-shell .ri-switch.reportit-chip[data-on] { display:flex; align-items:center; gap:10px; width:100%; border:0; border-radius:0; background:transparent; color:var(--notible-text); font-size:14px; text-align:left; white-space:nowrap; }
.reportit-shell .ri-switch.reportit-chip:hover { background:var(--notible-hover); }
.ri-switch::after { content:""; flex:none; margin-left:auto; width:36px; height:20px; border-radius:999px; background:radial-gradient(circle at 10px 50%, var(--notible-background) 7px, transparent 7.5px), var(--notible-faint); }
.ri-switch[aria-pressed=true]::after { background:radial-gradient(circle at 26px 50%, var(--notible-background) 7px, transparent 7.5px), var(--notible-accent); }
.ri-choice-name { min-width:0; overflow:hidden; text-overflow:ellipsis; }
.ri-choice .rp-note { flex:none; font-size:12.5px; color:var(--notible-muted); }
.ri-docs .ri-choice .rp-note[data-empty=yes] { color:var(--notible-warning); }

/* Other views: one outlined card of rows. Profiles: rules beside the active profile. */
.ri-pane { box-sizing:border-box; min-width:0; padding:4px 16px; border:1px solid var(--notible-border); border-radius:12px; overflow-wrap:anywhere; }
.ri-pane > * { margin-block:6px; }
.ri-pane > .reportit-bulkrow, .ri-pane > .reportit-col { display:flex; flex-direction:row; align-items:center; justify-content:space-between; min-height:48px; margin:0; border-bottom:1px solid var(--notible-border-subtle); gap:12px; }
.ri-pane > .reportit-col > .rp-note { min-width:26%; }
.ri-pane > .rp-note { display:block; }
.ri-pane > .reportit-bulkrow > :first-child { margin-right:auto; }
.ri-pane > .reportit-col > .rp-note:first-child, .ri-pane > .reportit-bulkrow > .rp-note:first-child { font-size:14px; color:var(--notible-text); }
.ri-pane > .reportit-col > .reportit-title-input { flex:0 1 420px; min-height:36px; font-size:14px; }
.ri-pane > .reportit-bulkrow > .ri-switch.reportit-chip { width:auto; flex:1; padding:0; background:transparent; }
.ri-pane.ri-profile { display:grid; grid-template-columns:minmax(0,1fr) minmax(0,1fr); align-items:start; gap:24px 32px; padding:0; border:0; }
.ri-pane.ri-profile > .reportit-col { display:flex; flex-direction:column; align-items:stretch; justify-content:start; gap:0; min-height:0; border:0; }
.ri-choice[aria-pressed=false] .ri-choice-name { color:var(--notible-muted); text-decoration:line-through; }
.ri-profile .ri-rule-group { margin:22px 0 10px; font-size:15px; font-weight:650; color:var(--notible-text); }
.ri-profile .ri-rule-menu > .ri-rule-group:first-child { margin-top:0; }
.ri-profile .ri-card.reportit-typechips { display:flex; flex-direction:column; flex-wrap:nowrap; gap:0; }
.ri-profile .reportit-col > .rp-note { margin-top:8px; padding:0 4px; font-size:13px; }
.ri-profile .reportit-col > .reportit-typechips:not(.ri-card) { margin-top:10px; }

.ri-docs [data-empty=yes] { color:var(--notible-warning); }
.ri-selection-card { border:1px solid var(--notible-border); border-radius:12px; overflow:hidden; }
.ri-selection-card .reportit-picklist > .rp-note { padding:14px 16px; }
.ri-selection-card + h3 { margin-top:16px; }
.ri-selection-card .reportit-picklist { border:0; border-radius:0; }
.ri-selection-card > button { width:100%; min-height:46px; border:0; border-top:1px solid var(--notible-border-subtle); border-radius:0; padding:0 16px; text-align:left; color:var(--notible-accent); font-size:14px; }
.ri-quick-details .ri-field { display:grid; grid-template-columns:minmax(0,1fr) minmax(0,1.15fr); align-items:center; gap:4px 12px; }
.ri-field :is(input,textarea) { box-sizing:border-box; width:100%; font-size:14px; background:var(--ri-fill); border-color:transparent; }
.ri-field textarea { resize:none; }
.ri-field :is(input,textarea):focus { border-color:var(--notible-accent); }
.ri-field .ri-required { grid-column:2; font-size:12px; }
.reportit-shell .ri-quick-details .ri-switch.reportit-chip { white-space:normal; border-bottom:1px solid var(--notible-border-subtle); }
.reportit-shell .ri-quick-details .ri-switch:last-child { border-bottom:0; }
.ri-pane > .reportit-col.ri-cover-host { display:block; padding-block:16px; border:0; }
.ri-card :is(.ri-pill) { cursor:pointer; font-family:inherit; max-width:none; padding-inline:12px; }
.ri-card .ri-pill:hover { background:var(--notible-active); }
:is(.ri-cover-logos,.ri-footer-card) .reportit-bulkrow > span:first-child { margin-right:auto; }
.ri-card:is(.ri-cover-logos,.ri-footer-card) > .reportit-bulkrow { flex-wrap:wrap; gap:8px; }
.reportit-shell .reportit-footer-fields { gap:0; margin-top:16px; padding-top:0; border-top:0; }
.ri-footer-card .reportit-title-input { flex:0 1 360px; min-height:34px; font-size:14px; background:var(--ri-fill); border-color:transparent; }
.ri-footer-card .reportit-title-input:focus { border-color:var(--notible-accent); }
.ri-footer-card .reportit-logo-status { font-size:13px; color:var(--notible-muted); }
.ri-footer-card .reportit-select-mount { min-width:180px; }

.ri-required { color:var(--notible-danger); }
.ri-outline .reportit-chip { display:flex; align-items:center; gap:10px; min-height:38px; padding:8px; border:1px solid transparent; border-radius:8px; background:transparent; color:var(--notible-text); font-size:14px; }
.ri-outline .reportit-chip span:first-child { color:var(--notible-muted); font-variant-numeric:tabular-nums; min-width:2ch; }
.ri-outline .reportit-chip span:last-child { white-space:nowrap; overflow:hidden; text-overflow:ellipsis; }
.ri-outline .reportit-chip:hover, .ri-zoom > button:hover { background:var(--notible-hover); }
.ri-outline .reportit-chip[aria-current] { border-color:var(--notible-accent); font-weight:600; }
.ri-bar .reportit-print { align-self:center; min-height:36px; padding:0 16px; border-radius:8px; font-size:14px; }
.ri-bar .ri-export { border-color:var(--notible-border); padding:0 12px; }
.reportit-preview-note { flex:1 1 200px; color:var(--notible-muted); font-size:12px; margin:0; }
.reportit-preview-bar { padding:2px 0 6px; gap:16px; }
.reportit-preview-bar .reportit-edit { color:var(--notible-text); font-size:13px; font-weight:600; }
.ri-zoom { background:var(--ri-fill); border-radius:10px; padding:3px; gap:2px; margin-left:auto; }
.ri-zoom > button.reportit-chip { border:none; background:transparent; color:var(--notible-text); min-height:30px; padding:0 10px; font-size:13px; font-weight:600; }
.ri-zoom > button.reportit-chip:hover { background:var(--notible-background); }
.ri-zoom > button:first-child { border-right:1px solid var(--notible-border); border-radius:6px 0 0 6px; }

@container (max-width:1000px) {
  .reportit-shell .reportit-builder:not(.ri-library) { grid-template-columns:196px minmax(0,1fr) minmax(0,1.15fr); gap:20px 24px; }
}
/* Narrow: the nav becomes a row above the two columns, as Settings stacks its nav. */
@container (max-width:820px) {
  .reportit-shell .reportit-builder:not(.ri-library) { grid-template-columns:minmax(0,1fr) minmax(0,1.1fr); gap:16px 20px; }
  .reportit-shell .ri-library { grid-template-columns:1fr 1fr; }
  .ri-nav { grid-column:1/-1; flex-direction:row; flex-wrap:wrap; gap:4px; }
  .ri-find { flex:0 0 210px; margin:0 8px 0 0; }
  .ri-nav .reportit-chip { min-height:36px; padding:6px 10px; gap:8px; }
  .ri-wide { grid-column:1/-1; }
  .ri-pane.ri-profile { grid-template-columns:minmax(0,1fr); }
  .ri-pane.ri-profile > .reportit-col:last-child { grid-row:1; }
  .ri-docs .ri-note, .ri-docs .ri-entry, .ri-output > *, .ri-card > * { padding-inline:12px; }
  .ri-docs .ri-scroll { --ri-step:18px; }
  .ri-docs .ri-entry { padding-inline-start:calc(8px + var(--ri-depth, 0) * 18px); }
  .ri-bar { gap:8px; }
}
@container (max-width:560px) {
  .reportit-shell .reportit-builder:not(.ri-library), .reportit-shell .ri-library { grid-template-columns:minmax(0,1fr); }
  .ri-find { flex-basis:100%; margin:0 0 6px; }
  .ri-heading { grid-template-areas:"mark title" "mark sub" "side side"; grid-template-columns:44px minmax(0,1fr); }
  .ri-heading .ri-side { justify-self:start; margin-top:8px; }
}
/* The host supplies a heading and Back outside the mount. Keep its sidebar toggle. */
.core-topbar:has(~ [data-plugin-view^="notible.reportit:"] .reportit) { margin:0; }
.core-topbar:has(~ [data-plugin-view^="notible.reportit:"] .reportit) > div:has(h1),
.core-topbar:has(~ [data-plugin-view^="notible.reportit:"] .ri-bar:not([hidden])) > .core-top-actions { display:none; }
/* No card here — the report sheet floats on the workspace background like the
   rest of the plugin chrome. Padding is just breathing room around the sheet. */
.reportit-preview { padding: 12px; background: var(--notible-hover); overflow: auto; max-height: 72vh; }

/* palette-exempt: the report is a fixed light document (black on white,
   always), not a themed surface — its colour literals are intentional and
   plugin-css-token-check skips this region. */
.rp-doc { color: #1a1a1a; font-family: Georgia, "Times New Roman", serif; font-size: 11pt; line-height: 1.55; width: 210mm; margin: 0 auto; padding: 0; text-align: left; }
.rp-doc * { box-sizing: border-box; }
.rp-page { position: relative; width: 210mm; height: 297mm; padding: 18mm 18mm 28mm; margin: 0 0 20px; background: #fff; box-shadow: 0 1px 6px rgba(0, 0, 0, .12); break-after: page; }
.rp-page:last-child { break-after: auto; }
.rp-page-content { display: flow-root; height: 251mm; overflow: visible; overflow-wrap: anywhere; }
.rp-doc .rp-page-content > :first-child { margin-top: 0; }
.rp-doc h1, .rp-doc h2, .rp-doc h3, .rp-doc h4, .rp-doc h5, .rp-doc h6 { font-family: system-ui, -apple-system, "Segoe UI", Roboto, sans-serif; color: #111; line-height: 1.25; }
.rp-doc .rp-cover { display: flow-root; padding: 18mm 0 0; border-top: 2px solid #222; }
.rp-doc .rp-cover-logos { display: flex; justify-content: space-between; align-items: center; gap: 16mm; margin-bottom: 32mm; }
.rp-doc .rp-cover-logos img { max-width: 70mm; max-height: 25mm; object-fit: contain; }
.rp-doc .rp-cover-eyebrow { font: 9pt system-ui, sans-serif; letter-spacing: .18em; color: #666; margin: 0 0 8mm; }
.rp-doc .rp-title { font-size: 30pt; font-weight: 700; margin: 0 0 8mm; white-space: normal; overflow: visible; text-overflow: clip; height: auto; max-height: none; overflow-wrap: anywhere; }
.rp-date { margin: 0 0 16px; color: #666; font-family: system-ui, sans-serif; font-size: 10pt; }
.rp-desc { margin: 0; max-width: 60ch; color: #333; }
.rp-doc .rp-toc-title { font-size: 22pt; margin: 0 0 10mm; }
.rp-doc .rp-toc-entry { display: flex; align-items: baseline; gap: 4mm; font-size: 11pt; line-height: 1.65; margin: 0 0 4mm; color: inherit; text-decoration: none; }
.rp-doc .rp-toc-page { margin-left: auto; flex: 0 0 4em; text-align: right; }
.rp-doc .rp-toc-number { min-width: 7mm; flex: none; color: #777; font: 9pt system-ui, sans-serif; font-variant-numeric: tabular-nums; }
.rp-section { margin: 0; }
.rp-doc .rp-section-title { font-size: 18pt; font-weight: 650; margin: 0 0 3mm; white-space: normal; overflow: visible; text-overflow: clip; height: auto; max-height: none; overflow-wrap: anywhere; }
.rp-doc .rp-section-head { margin-bottom: 8mm; }
.rp-section-type { margin: 2px 0 10px; font-family: system-ui, sans-serif; font-size: 8pt; color: #888; text-transform: lowercase; }
.rp-section-props { display: flex; flex-wrap: wrap; gap: 3mm 8mm; margin: 0 0 6mm; font-family: system-ui, -apple-system, "Segoe UI", sans-serif; font-size: 9pt; }
.rp-section-props > div { max-width:100%; overflow-wrap:anywhere; }
.rp-section-props dt { margin: 0; color: #888; }
.rp-section-props dt::after { content: ":"; }
.rp-section-props dd { margin: 0 0 0 4px; display: inline; color: #333; font-weight: 600; }
.rp-section-props dt, .rp-section-props dd { display: inline; }
.rp-body h3 { font-size: 13pt; margin: 16px 0 4px; }
.rp-body h4 { font-size: 11.5pt; margin: 14px 0 4px; }
.rp-body h5, .rp-body h6 { font-size: 11pt; margin: 12px 0 4px; }
.rp-body p { margin: 0 0 10px; }
.rp-doc .rp-link { color: #174678; text-decoration: underline; text-underline-offset: .12em; }
.rp-body ul, .rp-body ol { margin: 0 0 10px; padding-left: 1.6em; }
.rp-body li { margin: 3px 0; }
.rp-body .rp-continued > li { list-style: none; }
.rp-body .rp-continued > li > .rp-check { display: none; }
.rp-body li.rp-task { list-style: none; margin-left: -1.2em; }
.rp-check { display: inline-block; width: 10px; height: 10px; margin-right: 7px; border: 1px solid #555; border-radius: 2px; vertical-align: middle; }
.rp-check[data-on="yes"] { background: #555; }
.rp-body code { font-family: ui-monospace, Consolas, monospace; font-size: .9em; background: #f2f2f2; padding: 0 3px; border-radius: 3px; }
.rp-body pre { background: #f5f5f5; border: 1px solid #e2e2e2; border-radius: 4px; padding: 10px 12px; font: 9pt/1.45 ui-monospace, Consolas, monospace; white-space: pre-wrap; overflow-wrap: anywhere; margin: 0 0 12px; }
.rp-body blockquote { margin: 0 0 12px; padding-left: 12px; border-left: 3px solid #ccc; color: #444; }
.rp-body .rp-columns { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 0 24px; margin: 0 0 12px; }
.rp-body .rp-columns > p { margin: 0 0 4px; overflow-wrap: anywhere; }
.rp-hl { background: #fff2a8; padding: 0 2px; }
.rp-fields { table-layout: fixed; }
.rp-fields td:first-child { font-weight: 600; }
.rp-fields td > :last-child { margin-bottom: 0; }
.rp-table { width: 100%; border-collapse: collapse; margin: 0 0 12px; font-family: system-ui, -apple-system, "Segoe UI", sans-serif; font-size: 9.5pt; }
.rp-table th, .rp-table td { padding: 5px 8px; text-align: left; vertical-align: top; overflow-wrap: anywhere; border-bottom: 1px solid #e2e2e2; }
/* break-word preserves the min-content width of short labels in auto layout. */
.rp-table:not(.rp-fields,.rp-tight) > :is(thead,tbody) > tr > :is(td,th):not(.rp-token) { overflow-wrap: break-word; word-break: normal; }
/* Reserve intact metadata before distributing remaining space to comments. */
.rp-history:not(.rp-tight) > :is(thead,tbody) > tr > :nth-child(-n+3):not(.rp-token) { white-space: nowrap; }
.rp-table th { font-weight: 600; border-bottom: 1.5px solid #999; }
.rp-img { display: block; max-width: 100%; max-height: 240mm; width: auto; height: auto; object-fit: contain; margin: 6px 0 12px; }
.rp-doc .rp-section-head.rp-compact { margin-bottom:5px; }
.rp-section-head.rp-compact .rp-section-props { margin-bottom:0; }
.rp-diagram-slice { overflow:hidden; }
.rp-diagram-columns { display:flex; align-items:start; justify-content:center; gap:8px; }
.rp-outgoing { overflow:hidden; }
.rp-continues { display:block; text-align:center; font:600 10pt/22px system-ui; }
.rp-diagram { display: block; margin: 6px auto 12px; max-width: 100%; max-height: 230mm; height: auto; object-fit: contain; }
.rp-img-missing { margin: 6px 0 12px; color: #999; font-style: italic; font-size: 10pt; }
.rp-rule { border: 0; border-top: 1px solid #ccc; margin: 24px 0; }

/* Each sheet owns its footer, outside its measured content area. */
.rp-doc .rp-footer { position: absolute; left: 18mm; right: 18mm; bottom: 10mm; display: flex; align-items: center; gap: 6mm; padding-top: 3mm; border-top: 1px solid #ddd; color: #777; font-family: system-ui, -apple-system, "Segoe UI", sans-serif; font-size: 8pt; line-height: 1.3; }
.rp-doc .rp-footer-branding { display: flex; align-items: center; gap: 3mm; min-width: 0; flex: 1; overflow-wrap: anywhere; }
.rp-doc .rp-footer[data-align="right"] .rp-footer-branding { justify-content: flex-end; text-align: right; }
.rp-doc .rp-footer[data-align="left"] .rp-footer-branding { justify-content: flex-start; text-align: left; }
.rp-doc .rp-page-number { flex: none; white-space: nowrap; font-variant-numeric: tabular-nums; }
.rp-footer-logo { max-height: 11mm; max-width: 42mm; width: auto; object-fit: contain; }
.rp-footer-note { min-width: 0; }

/* Physical margins are repeated INSIDE EVERY explicit A4 sheet. */
@page { size: A4; margin: 0; }
@media print {
  body > *:not(#rp-print-host) { display: none !important; }
  html, body { margin: 0 !important; padding: 0 !important; width: auto !important; height: auto !important; overflow: visible !important; }
  #rp-print-host, #rp-print-host .rp-doc { display: block; }
  #rp-print-host { margin: 0; padding: 0; }
  .rp-doc { margin: 0; padding: 0; }
  .rp-page { margin: 0; box-shadow: none; print-color-adjust: exact; -webkit-print-color-adjust: exact; }
}
/* end palette-exempt */
`;

// --------------------------------------------------------------------- plugin

export default {
  manifest: {
    id: "notible.reportit",
    name: "ReportIt",
    version: "0.12.0",
    apiVersion: "1.31",
    description: "Create a quick PDF report or build a reusable document from notes, templates and reader profiles.",
    author: "Notible",
    permissions: ["data.read", "media.read", "pluginData", "workspace.ui"],
  },

  onload(context) {
    if (context.i18n?.t) t = (key, values) => context.i18n.t(key, values);
    this._disposables = [];
    this._disposables.push(context.views.register({
      id: "builder",
      title: t("ReportIt"),
      nav: true,
      navIcon: "bar-chart",
      mount: (host) => mountSurface(context, host),
    }));
  },

  onunload() {
    for (const disposable of this._disposables ?? []) disposable.dispose?.();
    this._disposables = [];
  },
};

// The ordinary report flattens nested list items. Preserve their indentation
// for the document outline, including imported editor list nodes.
function documentMarkdown(content) {
  const raw = String(content ?? "");
  if (!raw.includes('"listItem"')) return tiptapToMarkdown(raw);
  let doc;
  try { doc = JSON.parse(raw); } catch { return raw; }
  if (doc?.type !== "doc" || !Array.isArray(doc.content)) return tiptapToMarkdown(raw);
  const outline = (block, indent = "") => {
    if (!["bulletList", "orderedList"].includes(block.type)) return nodeToMarkdown(block);
    return (block.content ?? []).map(item => {
      const [first, ...rest] = item.content ?? [];
      return [indent + "- " + nodeToMarkdown(first), ...rest.map(child => outline(child, indent + "  "))].join("\n");
    }).join("\n");
  };
  return doc.content.map(node => outline(node)).join("\n");
}

// Document notes use one field per line, with JSON for structured values.
function documentProps(note) {
  try { return typeof note.props === "string" ? JSON.parse(note.props) : note.props; }
  catch { return null; }
}

function documentSource(note) {
  const fields = Object.assign(Object.create(null), documentProps(note));
  const markdown = documentMarkdown(note.content).replace(/\r\n?/g, "\n");
  let body = markdown.trim();
  let bodyLine = 1 + (markdown.slice(0, markdown.length - markdown.trimStart().length).match(/\n/g)?.length ?? 0);
  const fieldLines = Object.create(null);
  const header = /^---\n([\s\S]*?)\n---(?:\n|$)/.exec(body);
  const errors = [];
  if (header) {
    body = body.slice(header[0].length);
    const firstFieldLine = bodyLine + 1;
    bodyLine += header[0].split("\n").length - 1;
    for (const [index, line] of header[1].split("\n").entries()) {
      if (!line.trim()) continue;
      const pair = /^([^:]+):\s*(.*)$/.exec(line);
      if (!pair) { errors.push(line); continue; }
      const key = pair[1].trim(), value = pair[2].trim();
      fieldLines[key] = firstFieldLine + index;
      try {
        fields[key] = /^[\[{"]/.test(value) ? JSON.parse(value) : value;
      } catch { errors.push(key); }
    }
  }
  return { id: note.id, title: note.title, type: note.type, fields, body, bodyLine, fieldLines, errors };
}

function documentIndex(notes) {
  // Match Core's wikilinks, retaining every distinct hit at the winning rank.
  const normalize = value => value.trim().replace(/\s+/gu, " ").toLocaleLowerCase();
  const ids = new Map(), titles = new Map(), aliases = new Map();
  function add(index, value, note) {
    if (typeof value !== "string") return;
    const name = normalize(value);
    if (!name) return;
    if (!index.has(name)) index.set(name, new Set());
    index.get(name).add(note);
  }
  for (const note of notes) {
    ids.set(String(note.id), note);
    add(titles, note.title, note);
    add(aliases, String(note.id), note);
    const props = documentProps(note);
    for (const names of [props?.previousTitles, props?.aliases, props?.titleAliases]) {
      if (Array.isArray(names)) for (const name of names) add(aliases, name, note);
    }
  }
  const lookup = name => titles.get(name) ?? aliases.get(name);
  const sources = new Map();
  return key => {
    const target = key.split("|", 1)[0].trim();
    let note;
    if (target.startsWith("id:")) {
      note = ids.get(target.slice(3));
    } else {
      const whole = normalize(target);
      const anchor = whole.indexOf("#");
      const matches = lookup(whole) ?? (anchor > 0 ? lookup(whole.slice(0, anchor).trim()) : null);
      if (matches?.size > 1) return { error: "ambiguous" };
      note = matches?.values().next().value;
    }
    if (!note) return { error: "missing" };
    if (!sources.has(note.id)) sources.set(note.id, documentSource(note));
    return sources.get(note.id);
  };
}

export function documentTree(root, notes, defer = false) {
  const source = documentSource(root), resolve = defer ? null : documentIndex(notes);
  const tree = { source, children: [], diagnostics: [], continuous: source.fields.flow !== "pages" };
  const stack = [{ indent: -1, node: tree }];
  let count = 0;
  for (const [line, raw] of source.body.split("\n").entries()) {
    if (!raw.trim()) continue;
    const item = /^(\s*)(?:[-*+]|\d+\.)\s+(.+)$/.exec(raw);
    if (!item) { tree.diagnostics.push({ code: "syntax", line: line + 1 }); continue; }
    const indent = item[1].replace(/\t/g, "    ").length;
    while (stack.at(-1).indent >= indent) stack.pop();
    if (stack.length > 12) { tree.diagnostics.push({ code: "depth", line: line + 1 }); continue; }
    const [, label, flags = ""] = /^(.*?)(?:\s+\{(.*)\})?$/.exec(item[2].trim());
    const link = /^\[\[(.+?)\]\]$/.exec(label) || /^\[.*?\]\((id:[^)]+)\)$/.exec(label);
    const node = { id: "p" + ++count, title: label, children: [], diagnostics: [], line: line + 1 };
    stack.at(-1).node.children.push(node);
    stack.push({ indent, node });
    if (link && defer) node.key = link[1];
    else if (link) {
      const target = resolve(link[1]);
      if (target.error) node.diagnostics.push(target.error);
      else if (target.id === root.id || target.fields.reportit === "document") node.diagnostics.push("cycle");
      else { node.note = target; node.title = target.title; }
    } else if (label.startsWith("[[")) node.diagnostics.push("syntax");
    const options = flags.replace(/(?:^|,)\s*title:\s*("(?:\\.|[^"\\])*")/, (_, value) => {
      try { node.title = JSON.parse(value); node.override = true; } catch { node.diagnostics.push("syntax"); }
      return "";
    });
    for (const flag of options.split(",").map(s => s.trim()).filter(Boolean)) {
      if (["ref", "hidden", "unnumbered", "numbered", "diagram"].includes(flag)) node[flag] = true;
      else node.diagnostics.push("syntax");
    }
  }
  return tree;
}

// The form and the renderer must agree on which headings and paths exist.
function* sectionLines(body) {
  let fence = "";
  for (const line of body.split("\n")) {
    const marker = /^ *(~~~+|```+)/.exec(line)?.[1];
    if (marker) {
      if (!fence) fence = marker;
      else if (marker.startsWith(fence)) fence = "";
    }
    const match = !fence && /^(#{1,6})\s+(.+)$/.exec(line);
    yield { line, match };
  }
}

// Profile rules, saved template paths and wiki anchors must agree even
// when notes use different Unicode compositions or incidental spacing.
function headingKey(name) {
  return String(name).normalize("NFKC").replace(/\s+/gu, " ").trim()
    .replace(/\s*:$/u, "").toLowerCase();
}

function hiddenHeading(rules, name) {
  const key = headingKey(name);
  return rules?.some(rule => rule.type === "heading" && headingKey(rule.name) === key);
}

function sectionValue(body, heading) {
  const lines = [];
  let depth = 0;
  for (const { line, match } of sectionLines(body)) {
    if (match && depth && match[1].length <= depth) break;
    if (depth) lines.push(line);
    else if (match && match[2].trim() === heading) depth = match[1].length;
  }
  return lines.join("\n").trim();
}

const mappedPath = /^(title|body|props\.[^.[\]]+|section\..+)$/;
const mappedFormats = ["text", "date", "list"];

function mappedBlocks(node, layout, issue) {
  const { note } = node;
  const rich = value => normalizeHeadings(renderMarkdown(value, true));
  if (!layout) return rich(note.body);
  if (layout.type !== "keyValue" || !Array.isArray(layout.rows)) {
    issue("layout", node);
    return [];
  }
  const rows = [];
  for (const row of layout.rows) {
    const path = row?.from, format = row?.format ?? "text";
    if (typeof path !== "string" || typeof row.label !== "string" ||
        !mappedPath.test(path) || !mappedFormats.includes(format)) {
      issue("path", node, String(path));
      continue;
    }
    let value = path.startsWith("section.") ? sectionValue(note.body, path.slice(8))
      : path.startsWith("props.") ? note.fields[path.slice(6)] : note[path];
    if (value == null || !String(value).trim()) {
      if (!row.optional) issue("field", node, path, row.label);
      continue;
    }
    if (format === "date") {
      const writtenDay = String(value).match(/^\d{4}-\d{2}-\d{2}/)?.[0];
      if (writtenDay) value = writtenDay;
      else {
        const date = new Date(value);
        if (!Number.isFinite(date.getTime())) { issue("field", node, path); continue; }
        value = [date.getFullYear(), date.getMonth() + 1, date.getDate()]
          .map((part, i) => String(part).padStart(i === 0 ? 4 : 2, "0")).join("-");
      }
    }
    if (format === "list") value = (Array.isArray(value) ? value : String(value).split("\n"))
      .map(item => String(item).replace(/^[-*] /, ""))
      .filter(item => item.trim())
      .map(item => "- " + item).join("\n");
    rows.push({ label: row.label, blocks: rich(String(value)) });
  }
  const width = Number(layout.width);
  return [{ kind: "fields", width: width >= 10 && width <= 90 ? width : 20, rows }];
}

export function documentSections(root, notes, options = {}) {
  const tree = options.tree ?? documentTree(root, notes, true), resolve = documentIndex(notes);
  const fields = tree.source.fields, diagnostics = [...tree.diagnostics];
  const issue = (code, node, detail = "", row) => diagnostics.push({
    ...(row ? {row} : {}),
    code, severity: code === "hidden" ? "info" : "warning", id: node?.note?.id ?? root.id, title: node?.title ?? root.title, detail, line: node?.line,
  });
  const profileName = options.profile ?? fields.profile;
  const profile = profileName && fields.profiles && Object.hasOwn(fields.profiles, profileName)
    ? fields.profiles[profileName] : null;
  let blocked = false;
  const stop = (...args) => { blocked = true; issue(...args); };
  if (tree.source.errors.length) stop("syntax", null, tree.source.errors.join(", "));
  if ((profileName || (!options.tree && fields.profiles)) && (!Array.isArray(profile?.allow) ||
      !profile.allow.every(label => typeof label === "string"))) stop("profile", null, profileName);
  if (blocked) return { tree, sections: [], diagnostics, blocked };
  const knownLabels = Object.values(fields.profiles ?? {}).flatMap(p => Array.isArray(p?.allow) ? p.allow : [])
    .filter(label => typeof label === "string");
  const foldedLabels = new Set(knownLabels.map(label => label.toLocaleLowerCase()));
  const exclusion = label => {
    const expected = knownLabels.find(value => value.toLocaleLowerCase() === String(label).toLocaleLowerCase());
    return expected && !knownLabels.includes(label)
      ? t("Audience labels are case-sensitive. Use {expected} instead of {actual}.", { expected, actual: label })
      : "";
  };
  const allowed = (source, node) => {
    if (source.errors.length) { stop("syntax", node, source.errors.join(", ")); return false; }
    if (!profile) return true;
    if (profile.rules?.some(rule => matchesProperty(source,rule))) return false;
    if (profile.rules && !profile.legacy) return true;
    const label = source.fields.audience;
    if (!label && profile.unknown === "block") { stop("unlabelled", node); return false; }
    if (label && !profile.allow.includes(label)) { issue("excluded", node, exclusion(label)); return false; }
    return true;
  };
  const template = fields.template && resolve(String(fields.template));
  if (fields.template && template?.fields?.reportit !== "template") stop(template?.error || "template", null, fields.template);
  if (template?.errors?.length) stop("syntax", { note: template, title: template.title }, template.errors.join(", "));
  const layouts = options.tree?.layouts ?? template?.fields?.layouts ?? {};
  const chosen = (Array.isArray(options.tree?.properties) ? options.tree.properties : []).filter(key => typeof key === "string");
  const items = [];
  function visit(parent, prefix = "", counter = { value: 0 }, depth = 1, inherited = false) {
    for (const node of parent.children) {
      if (node.hidden) { issue("hidden", node); continue; }
      for (const code of node.diagnostics) issue(code, node);
      if (node.diagnostics.length) continue;
      if (node.key) {
        const target = resolve(node.key);
        if (target.error) { issue(target.error, node); continue; }
        node.note = target;
        if (!node.override) node.title = target.title;
        if (target.id === root.id || target.fields.reportit === "document") { issue("cycle", node); continue; }
        if (!allowed(target, node)) continue;
        node.note = audienceSource(target, profile, foldedLabels, resolve, allowed, (code, line, label) => {
          const location = { note: target, title: target.title, line };
          if (code === "syntax") stop(code, location, t("Invalid audience marker. Use {audience: label} at the end of a heading, list item or image."));
          else issue(code, location, label ? exclusion(label) : "");
        });
      }
      node.depth = depth;
      const unnumbered = node.unnumbered || (inherited && !node.numbered);
      node.number = unnumbered ? "" : prefix + ++counter.value;
      options.numbers?.set(node.id, node.number);
      items.push(node);
      if (node.number) visit(node, node.number + ".", undefined, depth + 1);
      else visit(node, prefix, counter, depth + 1, inherited || node.chapter || !node.note);
    }
  }
  visit(tree);
  if (options.outlineOnly) return {tree, diagnostics, blocked, sections: []};
  const first = new Map();
  items.forEach((node, i) => {
    if (node.note && !node.ref && !first.has(node.note.id)) first.set(node.note.id, i);
  });
  const visible = new Set(items);
  const sections = items.map(node => {
    const { note, title, number } = node;
    let blocks = [], properties = [];
    if (node.ref) {
      const target = first.get(note?.id);
      if (target == null) issue("reference", node);
      else blocks = [{ kind: "reference", target, label: items[target].number || items[target].title }];
    } else if (note) {
      const kind = note.fields.kind ?? note.type;
      const layout = Object.hasOwn(layouts, kind) ? layouts[kind] : null;
      // NO-388 FIELD-HIDE: hiding a property also hides a template row that prints it.
      const hiddenField = from => from?.startsWith("props.") &&
        profile.rules.some(rule => rule.type === "field" && rule.name === from.slice(6));
      const filtered = layout && profile?.rules ? {...layout,rows:layout.rows.filter(row =>
        !(row.from?.startsWith("section.") && hiddenHeading(profile.rules, row.from.slice(8))) &&
        !hiddenField(row.from) &&
        !profile.rules.some(rule => rule.type === "row" && rule.kind === kind && rule.id === row.id))} : layout;
      // NO-388 BLOCK-HIDE: body and section.X rows both read the stripped body.
      const shown = profile?.rules ? { ...note, body: hideBlocks(note.body, profile.rules).text } : note;
      blocks = mappedBlocks({ ...node, note: shown }, filtered, issue);
      // NO-388 DOC-PROPS: a template row from props.X already prints X.
      const owned = new Set((Array.isArray(layout?.rows) ? layout.rows : []).map(row => row?.from));
      properties = chosen.filter(key => !owned.has("props." + key) &&
        !profile?.rules?.some(rule => rule.type === "field" && rule.name === key))
        .map(key => ({ label: propertyLabel(note.fields, key), value: propertyText(note.fields[key]) }))
        .filter(p => p.value);
      if (node.diagram || layout?.diagram === true) {
        const diagram = chainDiagram(node, resolve, allowed, profile, issue);
        if (diagram) blocks.push(diagram);
      }
    }
    if (node.chain) {
      const jobs = [];
      function collect(parent) {
        for (const child of parent.children) {
          if (child.chapter || !visible.has(child)) continue;
          if (isJob(child.note)) jobs.push(child.title);
          collect(child);
        }
      }
      collect(node);
      if (jobs.length) blocks.push({kind:"code",lang:"mermaid",text:jobDiagram(jobs)});
    }
    return { title, number, depth: node.depth, blocks, properties };
  });
  return { tree, sections: blocked ? [] : sections, diagnostics, blocked };
}

export function documentModel(root, notes, options = {}) {
  const { tree, sections, diagnostics, blocked } = documentSections(root, notes, options);
  if (blocked) return { model: null, blocked, diagnostics };
  const fields = tree.source.fields;
  const model = reportModel({
    title: fields.title || root.title, description: [fields.subtitle, fields.version].filter(Boolean).join(" · "),
    dateText: fields.date, coverLogos: options.coverLogos, continuous: tree.continuous,
    footer: { pageNumbers: true },
    sections: sections.map(s => ({ ...s, title: [s.number, s.title].filter(Boolean).join(" ") })),
  });
  const depth = Number(fields.depth ?? 12);
  const history = Array.isArray(fields.history) ? fields.history : [];
  const cell = value => [{ kind: "text", text: String(value ?? "") }];
  model.history = { title: t("Change history"), properties: [], blocks: [{
    kind: "table", head: [t("Version"), t("Date"), t("Author"), t("Comment")].map(cell),
    rows: history.map(row => ["version", "date", "author", "comment"].map(key => cell(row?.[key]))),
  }] };
  const parts = ["cover", "contents", "history", "body"];
  const order = Array.isArray(fields.parts) ? fields.parts : parts;
  model.parts = [...new Set(order)].filter(part => parts.includes(part) && (part !== "history" || history.length));
  if (!model.parts.length) {
    diagnostics.push({ code: "syntax", id: root.id, title: root.title, detail: "parts" });
    return { blocked: true, model: null, diagnostics };
  }
  if (!model.parts.includes("body")) model.sections = [];
  // History has its own anchor after all placement IDs, regardless of print order.
  model.targets = model.parts.flatMap(part => {
    if (part === "body") return sections.flatMap((s, i) => s.depth <= depth ? [i] : []);
    if (part === "history" && String(fields.historyInContents) !== "false") return [model.sections.length];
    return [];
  });
  model.toc = model.targets.map(i => (model.sections[i] ?? model.history).title);
  return { model, diagnostics };
}

// Share suffix and code-span handling between label discovery and rendering.
function* audienceLines(text) {
  let fence = "";
  for (const [index, line] of text.split("\n").entries()) {
    const marker = /^\s*(`{3,}|~{3,})/.exec(line)?.[1];
    const inCode = Boolean(fence || marker);
    const heading = !inCode && /^\s*(#{1,6})\s+/.exec(line);
    const item = !inCode && /^\s*(?:[-*+]|\d+[.)])\s+/.test(line);
    // Only code examples are exempt from scanning. Mask spans without
    // changing offsets, then consume at most one supported suffix.
    const candidate = inCode ? "" : line.replace(/(?<!`)(`+)(?!`).+?(?<!`)\1(?!`)/g, span => "x".repeat(span.length));
    const suffix = /\{\s*audience\s*:\s*([^{}]+?)\s*\}\s*$/i.exec(candidate);
    const prefix = suffix ? candidate.slice(0, suffix.index).trimEnd() : candidate;
    const supported = heading || item || /^\s*!\[[^\]]*\]\([^)]+\)$/.test(prefix);
    const tag = supported && suffix?.[1].trim() ? suffix : null;
    const content = tag ? line.slice(0, tag.index).trimEnd() : line;
    yield { index, content, heading, item, inCode, fenced: Boolean(fence),
      label: tag?.[1].trim(), rest: tag ? prefix : candidate };
    if (!fence && marker) fence = marker;
    else if (fence && marker?.startsWith(fence) && line.trim() === marker) fence = "";
  }
}

// Levenshtein distance using one scoring row for each short target.
function resemblesAudience(key, target) {
  if (Math.abs(key.length - target.length) > 2) return false;
  const row = Array.from({ length: target.length + 1 }, (_, i) => i);
  for (let i = 1; i <= key.length; i++) {
    let diagonal = row[0];
    row[0] = i;
    for (let j = 1; j <= target.length; j++) {
      const above = row[j];
      row[j] = Math.min(above + 1, row[j - 1] + 1, diagonal + Number(key[i - 1] !== target[j - 1]));
      diagonal = above;
    }
  }
  return row[target.length] <= 2;
}

function invalidAudienceMarker(rest, foldedLabels) {
  if (!rest.includes("{")) return false;
  const trailingWord = /\{\s*audience\s*\}\s+([\p{L}\d_-]+)\s*$/iu.exec(rest)?.[1];
  if (trailingWord && foldedLabels?.has(trailingWord.toLocaleLowerCase())) return true;
  if (/\{\s*audience\s*\}\s*[:={]/i.test(rest)) return true;
  const literalFree = rest.replace(/\{\s*audience\s*\}/gi, "");
  if (/\{[^{}]*\baudience\b/i.test(literalFree)) return true;
  if (!foldedLabels) return false;
  for (const [, rawKey, value] of rest.matchAll(/\{([^{}:=]+)[:=]([^{}]*)\}/g)) {
    if (!foldedLabels.has(value.trim().toLocaleLowerCase())) continue;
    const key = rawKey.trim().toLowerCase();
    if (resemblesAudience(key, "audience") || resemblesAudience(key, "audiences")) return true;
  }
  return false;
}

// Remove excluded text before parsing Markdown, including local link labels and image alt text.
function audienceSource(source, profile, foldedLabels, resolve, allowed, report) {
  const permitted = label => !profile || (profile.rules && !profile.legacy) || profile.allow.includes(label);
  const clean = (text, firstLine) => {
    let skipHeading = 0, skipIndent = null;
    const output = [];
    for (const { index, content, heading, item, inCode, fenced, label, rest } of audienceLines(text)) {
      const lineNumber = firstLine == null ? undefined : firstLine + index;
      if (profile && invalidAudienceMarker(rest, foldedLabels)) {
        report("syntax", lineNumber);
        return "";
      }

      const indent = content.match(/^\s*/)[0].replace(/\t/g, "    ").length;
      if (!fenced && skipIndent !== null && content.trim() && indent <= skipIndent) skipIndent = null;
      if (skipIndent !== null) continue;
      if (heading && heading[1].length <= skipHeading) skipHeading = 0;
      if (skipHeading) continue;
      if (heading && hiddenHeading(profile?.rules, content.slice(heading[0].length))) {
        skipHeading = heading[1].length;
        continue;
      }
      if (label && !permitted(label)) {
        if (heading) skipHeading = heading[1].length;
        if (item) skipIndent = indent;
        report("excluded", lineNumber, label);
        continue;
      }
      let line = content;
      // Keep fenced labels nonempty so Mermaid can still draw the public diagram.
      if (profile) {
        if (profile.mentions?.some(pattern => pattern.test(line))) {
          report("mention", lineNumber);
          continue;
        }
        if (profile.rules && /\[\[|\]\(id:/.test(line)) {
          // A hidden destination invalidates its alias as well. Drop a line
          // containing malformed local links instead of printing raw markup.
          let unsafe = false;
          const rest = line.replace(/\[\[([^\]]+)\]\]|\[[^\]]*\]\((id:[^)]+)\)/g, (_,wiki,id) => {
            const destination = wiki?.split("|", 1)[0] ?? "";
            const anchor = destination.indexOf("#");
            const target = resolve(wiki || id);
            if (target.error || !allowed(target,{note:target,title:target.title}) ||
                (anchor >= 0 && hiddenHeading(profile.rules, destination.slice(anchor + 1)))) unsafe = true;
            return "";
          });
          if (unsafe || /\[\[|\]\(id:/.test(rest)) {
            if (unsafe) report("mention", lineNumber);
            continue;
          }
        }
        const replacement = inCode ? t("(omitted)") : "";
        line = line.replace(/!\[[^\]]*\]\(([^)]+)\)/g, (image, path) => {
          const label = source.fields.assets?.[path];
          if (!label || permitted(label)) return image;
          report("excluded", lineNumber, label);
          return replacement;
        });
        line = line.replace(/\[\[([^\]]+)\]\]|(?:\[[^\]]*\])?\((id:[^)]+)\)/g, (link, wiki, id) => {
          const target = resolve(wiki || id);
          if (target.error) { report(target.error); return replacement; }
          return allowed(target, { note: target, title: target.title }) ? link : replacement;
        });
      }
      output.push(line);
    }
    return output.join("\n");
  };
  const fields = Object.assign(Object.create(null), source.fields);
  // Chain identifiers are structural, never print the raw list through a template.
  if (profile) delete fields.steps;
  for (const [key, value] of Object.entries(fields)) {
    if (typeof value === "string") fields[key] = clean(value, source.fieldLines[key]);
    else if (Array.isArray(value) && key !== "steps") fields[key] = value.map(v => typeof v === "string" ? clean(v, source.fieldLines[key]) : v);
  }
  return { ...source, body: clean(source.body, source.bodyLine), fields };
}

function chainDiagram(node, resolve, allowed, profile, issue) {
  const steps = resolve("id:" + node.note.id).fields.steps;
  if (!Array.isArray(steps) || !steps.length) { issue("steps", node); return; }
  const lines = ["flowchart TD"];
  let previous = [], serial = 0;
  for (const step of steps) {
    const group = Array.isArray(step) ? step : [step];
    if (!group.length || group.length > 12) { issue("steps", node); continue; }
    const current = [];
    for (const key of group) {
      if (typeof key !== "string" || !key.trim()) { issue("steps", node); continue; }
      const job = resolve(key);
      if (job.error) { issue(job.error, node, key); continue; }
      if (job.id === node.note.id) { issue("cycle", node); continue; }
      let title = job.title;
      if (!allowed(job, { note: job, title })) {
        if (profile?.omitted === "drop") continue;
        title = t("(step omitted)");
      } else if ((job.fields.kind ?? job.type) !== "job") {
        issue("job", node, key);
        continue;
      }
      const id = "step" + ++serial;
      const label = String(title).replace(/\s+/g, " ").replace(/[^\p{L}\p{N} .,_()-]/gu,
        char => "#" + char.codePointAt(0) + ";");
      lines.push('  ' + id + '["' + label + '"]');
      for (const from of previous) lines.push("  " + from + " --> " + id);
      current.push(id);
    }
    if (current.length) previous = current;
  }
  if (serial) return { kind: "code", lang: "mermaid", text: lines.join("\n") };
}

// A placement owns its children. The same note can have many independent placements.
function locate(items, uid) {
  for (const [index, item] of items.entries()) {
    if (item.uid === uid) return { items, index, item };
    const child = locate(item.children, uid);
    if (child) return { ...child, parent: child.parent ?? item };
  }
}

function movePlacement(tree, uid, action) {
  const found = locate(tree, uid);
  if (!found) return;
  const { items, item, index, parent } = found;
  let dest = items, at;
  if (action === "indent") {
    if (!index) return;
    dest = items[index - 1].children;
    at = dest.length;
  } else if (action === "outdent") {
    if (!parent) return;
    const owner = locate(tree, parent.uid);
    dest = owner.items;
    at = owner.index + 1;
  } else {
    at = index + action;
    if (at < 0 || at >= items.length) return;
  }
  items.splice(index, 1);
  dest.splice(at, 0, item);
}

function liveNotes(rows) {
  return rows.filter(o => !o.trashed && !o.deleted_at && !o.trashed_at && !documentProps(o)?.trashed);
}

function matchesProperty(source, rule) {
  if (rule.type !== "property") return false;
  const value = source.fields[rule.name];
  return (Array.isArray(value) ? value : [value]).some(v => v != null && String(v) === rule.value);
}
// NO-388 BLOCK-HIDE: profile rules that drop whole block types from a note's
// body. The scanner mirrors renderMarkdown (and Core's `::: columns` block) so
// a hidden block disappears exactly where it would have printed.
export const BLOCK_KINDS = ["code","mermaid","compare","query","image","quote","divider","table","task","columns"];
const fenceKind = lang => ({mermaid:"mermaid",compare:"compare",notible:"query"})[lang] ?? "code";
const INLINE_IMAGE = /!\[[^\]]*\]\([^)\s]+(?:\s+"[^"]*")?\)/g;
export function blocksIn(text) {
  const lines = String(text ?? "").split("\n"), found = [];
  const listItem = /^(\s*)([-*+]|\d+\.)\s+(.*)$/;
  const separator = /^\s*\|?\s*:?-{3,}:?\s*(\|\s*:?-{3,}:?\s*)*\|?\s*$/;
  for (let i = 0; i < lines.length;) {
    const line = lines[i];
    const fence = /^\s*(`{3,}|~{3,})(.*)$/.exec(line);
    if (fence) {
      const close = new RegExp("^\\s*" + fence[1][0] + "{3,}\\s*$");
      let end = i + 1;
      while (end < lines.length && !close.test(lines[end])) end++;
      const lang = fence[2].trim().split(/\s+/)[0].toLowerCase();
      found.push({kind:fenceKind(lang),lang,start:i,end:Math.min(end + 1,lines.length)});
      i = end + 1;
      continue;
    }
    if (/^:::\s+columns\s*$/u.test(line)) {
      let end = i + 1;
      while (end < lines.length && lines[end].trim() !== ":::") end++;
      found.push({kind:"columns",start:i,end:Math.min(end + 1,lines.length)});
      i = end + 1;
      continue;
    }
    if (/^\s*([-*_])(\s*\1){2,}\s*$/.test(line)) { found.push({kind:"divider",start:i,end:i + 1}); i++; continue; }
    if (/^#{1,6}\s/.test(line)) { i++; continue; }
    if (/^\s*!\[[^\]]*\]\([^)\s]+(?:\s+"[^"]*")?\)\s*$/.test(line)) { found.push({kind:"image",start:i,end:i + 1}); i++; continue; }
    if (/^\s*>\s?/.test(line)) {
      let end = i;
      while (end < lines.length && /^\s*>\s?/.test(lines[end])) end++;
      found.push({kind:"quote",start:i,end});
      i = end;
      continue;
    }
    if (line.includes("|") && separator.test(lines[i + 1] ?? "") && lines[i + 1].includes("|")) {
      let end = i + 2;
      while (end < lines.length && lines[end].trim() && lines[end].includes("|")) end++;
      found.push({kind:"table",start:i,end});
      i = end;
      continue;
    }
    const item = listItem.exec(line);
    if (item && /^\[[ xX]\]\s+/.test(item[3])) {
      // A checklist item owns the indented plain lines renderMarkdown folds into it.
      let end = i + 1;
      while (end < lines.length && lines[end].trim() && /^\s+\S/.test(lines[end]) && !listItem.test(lines[end])) end++;
      found.push({kind:"task",start:i,end});
      i = end;
      continue;
    }
    for (const _ of line.matchAll(INLINE_IMAGE)) found.push({kind:"image",start:i,end:i + 1,inline:true});
    i++;
  }
  return found;
}
function blockRuleHides(rules, block) {
  return rules.some(rule => rule.type === "block" && rule.block === block.kind &&
    (block.kind !== "code" || !rule.lang || rule.lang === block.lang));
}
export function hideBlocks(text, rules) {
  const hidden = (rules ?? []).some(rule => rule.type === "block")
    ? blocksIn(text).filter(block => blockRuleHides(rules, block)) : [];
  if (!hidden.length) return {text: String(text ?? ""), removed: 0};
  const lines = String(text).split("\n");
  // Walk backwards so earlier line numbers stay valid. A removed block leaves
  // one blank line, which keeps the paragraphs around it apart; a checklist
  // item leaves nothing, so the rest of its list stays one list.
  for (const block of [...hidden].reverse()) {
    if (block.inline) {
      if (lines[block.start] == null) continue;
      const rest = lines[block.start].replace(INLINE_IMAGE, " ").replace(/\s{2,}/g, " ").trimEnd();
      lines[block.start] = rest.trim() ? rest : "";
      continue;
    }
    lines.splice(block.start, block.end - block.start, ...(block.kind === "task" ? [] : [""]));
  }
  return {text: lines.join("\n"), removed: hidden.length};
}

// NO-388 DOC-PROPS: a property's printed label and value, as Quick report shows them.
function propertyLabel(fields, key) {
  const custom = Array.isArray(fields?._customFields) ? fields._customFields.find(f => f?.key === key) : null;
  return typeof custom?.label === "string" && custom.label.trim() ? custom.label : propLabelOf(key);
}
function propertyText(value) {
  if (Array.isArray(value)) return value.filter(v => v != null && typeof v !== "object").map(String).filter(v => v.trim()).join(", ");
  return value == null || typeof value === "object" ? "" : String(value).trim();
}
// Keys a person set on the note: schema/custom fields and plain props, never
// ReportIt's own structure or Core bookkeeping.
const structuralField = key => key.startsWith("_") || internalField(key) ||
  ["reportit","steps","assets","audience","layouts","profiles","previousTitles","aliases","titleAliases","trashed"].includes(key);
export function documentPropertyKeys(sources) {
  const keys = new Map();
  for (const source of sources) for (const [key, value] of Object.entries(source.fields))
    if (!structuralField(key) && propertyText(value) && !keys.has(key)) keys.set(key, propertyLabel(source.fields, key));
  return keys;
}

function isJob(note) {
  return ["job","zadanie"].includes(String(note?.fields.kind ?? note?.type).toLowerCase());
}
function jobDiagram(titles) {
  const lines = ["flowchart TD"];
  titles.forEach((title,i) => {
    const safe = String(title).replace(/\s+/g," ").replace(/[^\p{L}\p{N} .,_()-]/gu,c=>"#"+c.codePointAt(0)+";");
    lines.push('  step' + (i+1) + '["' + safe + '"]');
    if (i) lines.push("  step" + i + " --> step" + (i+1));
  });
  return lines.join("\n");
}

const documentParts = ["cover","contents","history","body"];

export function builderModel(doc, rows, coverLogos, numbers) {
  const notes = liveNotes(rows);
  const ids = new Set(notes.map(n => String(n.id)));
  const diagnostics = [];
  function convert(item) {
    if (item.noteId && !ids.has(String(item.noteId))) diagnostics.push({ code: "missing", title: item.label, id: item.noteId });
    return { id: item.uid, title: item.label, chapter: item.chapter, chain: item.chapter && item.diagram,
      numbered: item.numbered === true, unnumbered: item.numbered === false, override: item.chapter || item.override, hidden:item.hidden, diagram:item.legacyDiagram, key: item.noteId && "id:" + item.noteId,
      diagnostics: [], children: item.children.map(convert) };
  }
  const root = { id: "", title: doc.title, content: "" };
  const tree = { source: documentSource(root), diagnostics: [], continuous: doc.flow !== "pages", children: doc.items.map(convert) };
  const fields = tree.source.fields;
  fields.history = doc.legacyHistory;
  fields.historyInContents = doc.historyInContents;
  fields.depth = doc.depth ?? 12;
  fields.parts = (doc.order ?? documentParts).filter(p => !doc.omit?.includes(p));
  fields.subtitle = doc.subtitle;
  fields.date = doc.date;
  tree.layouts = doc.layouts;
  tree.properties = doc.properties;
  fields.profiles = doc.profiles;
  fields.profile = doc.profile;
  const selected = doc.profile && doc.profiles?.[doc.profile];
  if (selected?.rules) {
    // Drop literal mentions in prose and hand-written diagrams too. Match
    // whole titles to avoid treating a short name as part of another word.
    const hiddenTitles = notes.filter(n => selected.rules.some(rule =>
      rule.type === "property" && matchesProperty(documentSource(n),rule)))
      .map(n => n.title?.trim()).filter(Boolean);
    const mentions = hiddenTitles.map(title=>new RegExp("(?<![\\p{L}\\p{N}_])" +
      title.replace(/[.*+?^${}()|[\]\\]/g,"\\$&") + "(?![\\p{L}\\p{N}_])","iu"));
    fields.profiles = {...doc.profiles,[doc.profile]:{...selected,mentions}};
  }
  if (numbers) return documentSections(root, notes, {tree, numbers, outlineOnly:true});
  if (doc.historyId && (fields.parts.includes("history") || (fields.parts.includes("cover") && !doc.version))) {
    const source = notes.find(n => n.id === doc.historyId);
    if (!source) diagnostics.push({code:"missing", title:t("Change history")});
    else {
      const history = documentSource(source);
      const active = doc.profile && fields.profiles?.[doc.profile];
      if (active?.rules?.some(rule => matchesProperty(history,rule))) {
        return {blocked:true,diagnostics:[{code:"profile",title:t("History hidden by profile")}]};
      }
      const safe = active ? audienceSource(history,active,new Set(),documentIndex(notes),
        target=>!active.rules?.some(rule=>matchesProperty(target,rule)),code=>{
          if (code === "mention") diagnostics.push({code});
          else diagnostics.push({code:"profile",title:t("Check history links")});
        }) : history;
      const table = renderMarkdown(safe.body).find(b => b.kind === "table");
      if (history.errors.length || table?.head.length !== 4 || !table.rows.length)
        diagnostics.push({code:"history",title:t("Use a four-column table with at least one row.")});
      else fields.history = table.rows.map(cells => {
        const [version,date,author,comment] = cells.map(cell => cell.map(token => token.text ?? "").join(""));
        return {version,date,author,comment};
      });
    }
  }
  fields.version = doc.version || fields.history?.at(-1)?.version;
  if (diagnostics.some(d=>d.code !== "mention")) return { diagnostics, blocked: true };
  const result = documentModel(root, notes, { tree, coverLogos });
  if (result.model && doc.pdfLinks===false) result.model.pdfLinks = false;
  result.diagnostics.push(...diagnostics);
  return result;
}

// Import from the experimental note format, resolving links once against
// the same index as the legacy renderer. Never persist an incomplete import.
export function importDocument(root, rows) {
  const notes = liveNotes(rows), tree = documentTree(root,notes);
  const fields = tree.source.fields, diagnostics = [...tree.diagnostics];
  const configs = [root];
  const uid = () => crypto.randomUUID();
  const fail = (code,detail) => diagnostics.push({code, detail});
  if (fields.reportit !== "document" || tree.source.errors.length) fail("syntax",tree.source.errors.join(", "));
  const convert = node => {
    for (const code of node.diagnostics) diagnostics.push({code,title:node.title,line:node.line});
    return {uid:uid(),chapter:!node.note,noteId:node.note?.id,label:node.title,
      override:node.override,hidden:node.hidden,legacyDiagram:node.diagram,
      numbered:node.unnumbered ? false : node.numbered ? true : undefined,
      children:node.children.map(convert)};
  };
  const doc = {title:fields.title || root.title,items:tree.children.map(convert),subtitle:fields.subtitle,
    date:fields.date,version:fields.version,depth:Number(fields.depth ?? 12),profile:fields.profile,
    importId:root.id,legacyHistory:fields.history,flow:fields.flow,historyInContents:fields.historyInContents};
  if (fields.parts) {
    if (!Array.isArray(fields.parts) || fields.parts.some(p=>!documentParts.includes(p))) fail("syntax","parts");
    else {
      doc.omit=documentParts.filter(p=>!fields.parts.includes(p));
      doc.order=[...new Set([...fields.parts,...doc.omit])];
    }
  }
  if (fields.template) {
    const template = documentIndex(notes)(String(fields.template));
    if (template.error || template.errors?.length || template.fields?.reportit!=="template" || !template.fields.layouts)
      fail(template.error || "template",fields.template);
    else {
      configs.push(notes.find(n=>n.id===template.id));
      doc.layouts = structuredClone(template.fields.layouts);
      for (const [kind,layout] of Object.entries(doc.layouts)) {
        if (layout?.type!=="keyValue" || !Array.isArray(layout.rows)) {fail("layout",kind);continue;}
        layout.width ??= 20;
        for (const row of layout.rows) {
          if (typeof row?.label!=="string" || !mappedPath.test(row.from) || !mappedFormats.includes(row.format ?? "text")) fail("field",kind);
          else row.id=uid();
        }
      }
    }
  }
  if (fields.profiles) {
    doc.profiles = Object.fromEntries(Object.entries(fields.profiles).map(([name,p])=>{
      if (!Array.isArray(p?.allow) || !p.allow.every(s=>typeof s==="string")) fail("profile",name);
      return [name,{...p,name,legacy:true,rules:[]}];
    }));
    if (!Object.hasOwn(doc.profiles,doc.profile)) fail("profile",doc.profile);
  } else if (doc.profile) fail("profile",doc.profile);
  if (!diagnostics.length) {
    const result = builderModel(doc,notes);
    if (!result.model) diagnostics.push(...result.diagnostics);
    else diagnostics.push(...result.diagnostics.filter(d=>["field","layout","path","steps","job","missing","syntax"].includes(d.code)));
  }
  return {doc,configs,diagnostics};
}

function warningText(d) {
  const note = d.title || t("Untitled");
  if (d.code === "field") {
    const section = d.detail?.startsWith("section.");
    const values = {note, name:d.detail?.replace(/^(props|section)\./, ""), row:d.row || d.detail};
    return (section ? t("“{note}” has no “{name}” section (row “{row}”).",values)
      : t("Check “{name}” in “{note}” (row “{row}”).",values)) + " " + t("If this row can be empty, mark it Optional.");
  }
  if (d.code === "missing") return t("Missing note. Restore it or remove the placement before exporting.") + (d.title ? " " + note : "");
  if (d.code === "history") return d.title;
  if (d.code === "profile") return d.id == null && d.title ? d.title : t("Check the selected profile.");
  if (d.code === "layout" || d.code === "path") return t("Check the template and row sources for “{note}”.",{note});
  if (d.code === "excluded" || d.code === "hidden") return t("“{note}” is excluded from this document.",{note});
  if (d.code === "syntax") return t("Check the formatting in “{note}”.",{note});
  return t("Check the links and references in “{note}”.",{note});
}

const internalField = key => ["schemaApplied","schemaScope"].includes(key);

export function documentPanel(context, pool) {
  const imported = new Map();
  const data = context.pluginData;
  const button = (textContent, onclick, title = textContent) => el("button", {
    type: "button", className: "reportit-chip", textContent, title, ariaLabel: title, onclick,
  });
  const row = (...kids) => el("div", { className: "reportit-bulkrow" }, kids);
  const toggleButton = (name, value, change) => {
    const control = button(name + " · " + (value ? t("On") : t("Off")),change,name);
    control.setAttribute("aria-pressed",String(!!value));
    control.dataset.on = value ? "yes":"no";
    return control;
  };
  const col = (...kids) => el("div", { className: "reportit-col" }, kids);
  const label = textContent => el("h3", { className: "reportit-col-head", textContent });
  const hint = textContent => el("span", { className: "rp-note", textContent });
  const input = (placeholder, value = "") => el("input", { className: "reportit-title-input", placeholder, ariaLabel: placeholder, value });
  const status = el("p", { className: "rp-note", role: "status" });
  const generate = button(t("Preview document"));
  generate.className = "reportit-generate";
  const diagnostics = col(), library = col(), editor = col(), options = col();
  diagnostics.classList.add("reportit-diagnostics");
  const cover=col(), historyPane=col();
  cover.classList.add("ri-cover-host");
  const panel = el("div", { className: "reportit-builder ri-docs", hidden: true },[generate,status]);
  const views=[t("Outline"),t("Profiles"),t("Properties"),t("Templates"),t("Cover & contents"),t("Change history")];
  let view=0, profileControl;
  const profileRow=row();
  function mountProfile(){
    profileControl?.dispose();
    const host=el("div",{className:"reportit-select-mount"});
    profileRow.replaceChildren(hint(t("Reader profile")),host);
    const options=[{value:"",label:t("Full")},...Object.entries(doc.profiles).map(([value,p])=>({value,label:p.name||value}))];
    const onChange=id=>{doc.profile=id;changed();};
    if(context.ui?.mountSelect){
      profileControl=context.ui.mountSelect(host,{value:doc.profile||"",ariaLabel:t("Reader profile"),options,onChange});
    }else{
      for(const {value,label} of options) host.append(button(label,()=>onChange(value)));
    }
  }
  function navigate(i){view=i;describe=null;render();}
  const search = input(t("Search titles…"));
  const filters = new Map(), list = col(), tree = col();
  list.classList.add("ri-scroll");
  tree.classList.add("ri-scroll");
  let notes, lookup, doc, key, version, records, describe, failed, disposed;
  const uid = () => crypto.randomUUID();
  const updateNotes = rows => {
    pool = rows;
    lookup = new Map(liveNotes([...(doc?.samples ?? []), ...rows]).map(o => [o.id, o]));
    notes = [...lookup.values()].filter(o => (o.type === "note" || o.content != null && !["space","project","folder"].includes(o.type)) && !documentSource(o).fields.reportit);
  };
  updateNotes(pool);
  let pending = Promise.resolve();
  function write(task) {
    pending = pending.then(async () => {
      if (failed) return;
      status.textContent = t("Saving…");
      await task();
      status.textContent = t("Saved");
    }).catch(error => {
      failed = true;
      status.textContent = String(error).includes("conflict") ? t("Changed on another device. Reload or save a copy.") : String(error);
      generate.disabled = true;
      panel.inert = !panel.contains(status);
      editor.inert = library.inert = options.inert = true;
      status.append(row(button(t("Reload"), () => open(key)), button(t("Save a copy"), () => create(structuredClone(doc)))));
    });
    return pending;
  }
  function save() {
    const value = structuredClone(doc);
    return write(async () => {
      ({version} = await data.set(key, {schema: 1, doc: value}, {expectedVersion: version}));
      if (value.importId) imported.set(value.importId,key);
      records.set(key, value.title);
    });
  }
  async function open(id, initial) {
    panel.inert = true;
    try {
      await pending;
      const record = id && !initial ? await data.get(id) : null;
      if (id && !initial && record?.value?.schema !== 1) throw Error(t("Document unavailable"));
      view=0;
      doc = initial ?? record?.value.doc;
      updateNotes(pool);
      version = record?.version ?? 0;
      key = id;
      failed = false;
      editor.inert = library.inert = options.inert = false;
      describe = null;
      diagnostics.replaceChildren();
      status.replaceChildren();
      if (initial) await save();
      render();
    } catch (e) { status.textContent = String(e); }
    finally { panel.inert = false; }
  }
  const create = value => open("doc:" + uid(), value);
  async function showList() {
    if (records) return;
    try {
      const entries = await data.list("doc:");
      records = new Map(await Promise.all(entries.map(async ({key}) => {
        const saved = (await data.get(key))?.value.doc;
        if (saved?.importId) imported.set(saved.importId,key);
        return [key,saved?.title];
      })));
      if (!disposed) render();
    } catch (e) { status.textContent = String(e); }
  }
  function add(note) {
    if (describe === "history") { doc.historyId = note.id; describe = null; }
    else if (describe) { describe.noteId = note.id; describe = null; }
    else {
      const item = placement(note);
      doc.items.push(item);
      return changed(item.uid);
    }
    changed();
  }
  function placement(note) {
    return { uid: uid(), noteId: note.id, label: note.title, children: [] };
  }
  // Compute destinations after removing the moving subtree. At an edge,
  // walk up from the previous row until the requested level is reached.
  function dragFrom(node, payload) {
    node.onpointerdown = e => {
      if (e.button || !e.isPrimary || e.target.closest("button,input,summary")) return;
      e.preventDefault();
      node.setPointerCapture(e.pointerId);
      const moving = payload.note ? placement(payload.note) : locate(doc.items,payload.uid).item;
      let ghost, line, frame, target, pointer, rows, step;
      const excludedRows = [];
      function reset() {
        cancelAnimationFrame(frame);
        ghost?.remove();
        line?.remove();
        for (const r of rows ?? []) r.node.style.translate = "";
        node.onpointermove = node.onpointerup = node.onlostpointercapture = node.onpointercancel = null;
        node.removeAttribute("aria-grabbed");
      }
      function start() {
        node.setAttribute("aria-grabbed","true");
        ghost = node.cloneNode(true);
        ghost.inert = true;
        ghost.classList.add("ri-floating");
        ghost.style.width = node.getBoundingClientRect().width + "px";
        ghost.setAttribute("aria-hidden","true");
        line = el("span",{className:"ri-drop"});
        panel.append(ghost,line);
        const entries = [...tree.querySelectorAll(".ri-entry")];
        let index = 0;
        rows = [];
        function visit(items,parent,skip) {
          for (const item of items) {
            const row = {node:entries[index++],item,parent,depth:parent ? parent.depth+1 : 0};
            const excluded = skip || item === moving;
            if (excluded) excludedRows.push(row.node);
            else rows.push(row);
            visit(item.children,row,excluded);
          }
        }
        visit(doc.items,null,false);
        step = parseFloat(getComputedStyle(tree).getPropertyValue("--ri-step")) || 22;
      }
      function preview() {
        const {clientX:x,clientY:y} = pointer;
        ghost.style.left = x+14+"px";
        ghost.style.top = y+14+"px";
        const box = tree.getBoundingClientRect();
        const inside = x>=box.left && x<=box.right && y>=box.top && y<=box.bottom;
        if (!inside || excludedRows.some(n=>{
          const rect = n.getBoundingClientRect();
          return y>=rect.top && y<rect.bottom;
        })) {
          target = null;
          line.hidden = true;
          for (const r of rows) r.node.style.translate = "";
          return;
        }
        // offsetTop is independent of the animated gap.
        const origin = box.top + tree.clientTop - tree.scrollTop;
        let gap = rows.findIndex(r=>origin+r.node.offsetTop+r.node.offsetHeight*.75>y);
        if (gap<0) gap = rows.length;
        const hit = rows[gap];
        let parent;
        const end = tree.querySelector('[data-drop-before=""]');
        if (hit && y>=origin+hit.node.offsetTop+hit.node.offsetHeight*.25) {
          parent = hit;
          gap++;
        } else if (y<origin+end.offsetTop) {
          const depth = Math.max(0,Math.round((x-box.left-18)/step));
          parent = rows[gap-1];
          while (parent && parent.depth>=depth) parent = parent.parent;
        }
        // An ancestor-level insertion must follow all its descendants.
        while (gap<rows.length && rows[gap].depth>(parent ? parent.depth+1 : 0)) gap++;
        const before = rows[gap];
        const dest = parent?.item.children ?? doc.items;
        const at = before && before.parent?.item === parent?.item ? dest.indexOf(before.item) : dest.length;
        if (target?.dest === dest && target.at === at) return;
        target = {dest,at,anchor:before?.node ?? end};
        const copy = structuredClone(doc.items);
        const old = locate(copy,moving.uid);
        if (old) old.items.splice(old.index,1);
        const siblings = parent ? locate(copy,parent.item.uid).item.children : copy;
        const index = at - Number(dest.slice(0,at).includes(moving));
        siblings.splice(index,0,moving);
        const labels = new Map();
        builderModel({...doc,items:copy},[...lookup.values()],[],labels);
        line.replaceChildren(el("span",{textContent:"→ " + (labels.get(moving.uid) || "–")}));
        line.hidden = false;
        line.style.left = box.left+12+(parent ? (parent.depth+1)*step : 0)+"px";
        line.style.right = innerWidth-box.right+12+"px";
        rows.forEach((r,i)=>r.node.style.translate = i>=gap ? "0 14px" : "");
      }
      function tick() {
        if (!node.isConnected) return reset();
        const b = tree.getBoundingClientRect(), {clientX:x,clientY:y} = pointer;
        if (x>=b.left && x<=b.right && y>=b.top && y<=b.bottom) {
          const delta = y<b.top+28 ? -8 : y>b.bottom-28 ? 8 : 0;
          if (delta) { tree.scrollTop += delta; preview(); }
        }
        if (target) {
          const top = b.top+tree.clientTop+target.anchor.offsetTop-tree.scrollTop;
          line.style.top = Math.min(b.bottom-10,Math.max(b.top+10,top))+"px";
          line.hidden = false;
        }
        frame = requestAnimationFrame(tick);
      }
      node.onlostpointercapture = node.onpointercancel = reset;
      node.onpointermove = move => {
        pointer = move;
        if (!ghost) {
          if (Math.hypot(e.clientX-move.clientX,e.clientY-move.clientY)<5) return;
          start();
          frame = requestAnimationFrame(tick);
        }
        preview();
      };
      node.onpointerup = () => {
        reset();
        if (!target) return;
        if (payload.note && describe) return add(payload.note);
        const {dest,at} = target;
        const old = locate(doc.items,moving.uid);
        const index = at - Number(dest.slice(0,at).includes(moving));
        if (old) old.items.splice(old.index,1);
        dest.splice(index,0,moving);
        changed(moving.uid,true);
      };
    };
  }
  function dropAt(node, before = "") { node.dataset.dropBefore = before; }
  const numbers = new Map(), numbering = new Map();
  function drawList() {
    list.replaceChildren();
    for (const note of notes) {
      if (!note.title.toLocaleLowerCase().includes(search.value.trim().toLocaleLowerCase())) continue;
      const ancestors = new Set();
      for (let p = note.parentId ?? note.parent_id; p && !ancestors.has(p);) {
        ancestors.add(p);
        const owner = lookup.get(p);
        p = owner?.parentId ?? owner?.parent_id;
      }
      if ([...filters].some(([key,id]) => key === "type" ? note.type !== id : !ancestors.has(id))) continue;
      const fields = documentSource(note).fields;
      // NO-388: custom properties by their label, never the internal custom_* key.
      const props = Object.entries(fields).filter(([k,v]) => k !== "kind" && !structuralField(k) && ["string","number"].includes(typeof v))
        .slice(0, 3).map(([k,v]) => propertyLabel(fields, k) + ": " + v).join(" · ");
      const used = numbers.has(note.id);
      const entry = row(el("small",{textContent:typeLabel(note.type)}), el("strong", { textContent: note.title }),
        button(used && !describe ? "✓" : "+", () => add(note), t("Add note") + " · " + note.title));
      entry.classList.add("ri-note");
      entry.title = [note.title, fields.kind ?? note.type, props,
        used && t("In document: {numbers}", {numbers: numbers.get(note.id).join(", ")})
      ].filter(Boolean).join(" · ");
      entry.classList.toggle("ri-used",used && !describe);
      dragFrom(entry, { note });
      list.append(entry);
    }
    if (!list.childElementCount) list.append(hint(t("No matching notes")));
  }
  search.oninput = drawList;
  function drawLibrary() {
    const menu=el("div",{className:"ri-search-menu",popover:"auto"});
    const toggle=el("button",{type:"button",className:"ri-filter-button",ariaLabel:t("Filter")},[icon("filter")]);
    toggle.popoverTargetElement=menu;
    search.classList.add("reportit-search");
    const bar=el("div",{className:"reportit-filters"},[icon("search"),search,toggle,menu]);
    keepPlaced(menu,()=>{
      const rect=bar.getBoundingClientRect();
      menu.style.left=Math.max(8,Math.min(rect.left,innerWidth-308))+"px";
      menu.style.top=rect.bottom+4+"px";
      menu.style.maxHeight=Math.max(100,innerHeight-rect.bottom-16)+"px";
    });
    const active=row();
    const chip=(name,action)=>el("button",{type:"button",className:"reportit-chip",textContent:name,onclick:action});
    for (const [type,name] of [["type",t("Type")],["space",t("Workspace")],["project",t("Project")],["folder",t("Folder")]]) {
      const options=type==="type" ? new Map(notes.map(n=>[n.type,typeLabel(n.type)]))
        : new Map([...lookup.values()].filter(o=>o.type===type).map(o=>[o.id,o.title]));
      const value=filters.get(type);
      const choose=id=>{
        if(id) filters.set(type,id); else filters.delete(type);
        drawLibrary();
      };
      if(value) active.append(chip(name+" · "+(options.get(value)??"—")+" ×",()=>choose()));
      if(!options.size) continue;
      const group=col(), choices=row();
      group.append(label(name));
      choices.style.cssText="max-height:112px;overflow:auto;display:flex;flex-wrap:wrap;gap:5px";
      const query=input(name);
      query.setAttribute("aria-label",name);
      if(options.size>8) group.append(query);
      const sorted=[...options].sort((a,b)=>a[1].localeCompare(b[1]));
      query.oninput=()=>{
        choices.replaceChildren();
        for(const [id,title] of [["",t("All")],...sorted]){
          if(id && !title.toLocaleLowerCase().includes(query.value.trim().toLocaleLowerCase())) continue;
          const item=chip(title,()=>choose(id));
          item.dataset.on=(value??"")===id?"yes":"no";
          choices.append(item);
        }
      };
      query.oninput();
      group.append(choices);
      menu.append(group);
    }
    const head=label(t("Notes"));
    head.append(el("span",{className:"reportit-count",textContent:String(notes.length)}));
    library.replaceChildren(head,bar);
    if(filters.size) {
      active.append(chip(t("Clear all"),()=>{filters.clear();drawLibrary();}));
      library.append(active);
    }
    library.append(list);
    if(describe) library.prepend(hint(describe==="history"?t("Choose the history note"):t("Choose a description note")));
    drawList();
  }
  function changed(focusId, settle = false) {
    const positions = [list,tree];
    for (let p = panel; p; p = p.parentElement) positions.push(p);
    const scroll = positions.map(p=>[p,p.scrollLeft,p.scrollTop]);
    render();
    for (const [p,x,y] of scroll) { p.scrollLeft=x; p.scrollTop=y; }
    const entry = focusId && [...tree.children].find(n=>n.dataset.dropBefore===focusId);
    if (entry) {
      entry.querySelector("summary").focus({preventScroll:true});
      const b = tree.getBoundingClientRect(), r = entry.getBoundingClientRect();
      tree.scrollTop += Math.min(0,r.top-b.top) || Math.max(0,r.bottom-b.bottom);
      if (settle && !matchMedia("(prefers-reduced-motion: reduce)").matches)
        entry.animate([{transform:"translateY(-5px)",opacity:.65},{transform:"none",opacity:1}],{duration:160});
    }
    void save();
  }
  // Templates and profiles belong to the same optimistic revision as their
  // placements. A profile can never read a half-updated set of row ids.
  const expanded = new Set();
  let selectedKind, sampleId;
  function group(name) {
    const box = el("details",{open:expanded.has(name)},[el("summary",{textContent:name})]);
    box.ontoggle = () => { if (box.isConnected) box.open ? expanded.add(name) : expanded.delete(name); };
    return box;
  }
  function picker(name, choices, choose) {
    const box = el("details",{},[el("summary",{textContent:name})]);
    for (const [value,title] of choices) box.append(button(title,()=>{box.open=false; choose(value);}));
    return box;
  }
  function drawTemplates(box, catalog, sources) {
    box.append(hint(t("Map headings and properties to rows for each note kind.")));
    doc.layouts ??= {};
    const others = [...records].filter(([id,title]) => id !== key && title);
    if (others.length) {
      box.append(picker(t("Copy templates from…"),others,async id => {
        const destination = doc;
        try {
          const record = await data.get(id);
          if (disposed || destination !== doc || failed) return;
          if (record?.value?.schema !== 1) throw Error(t("Document unavailable"));
          const layouts = structuredClone(record.value.doc.layouts ?? {});
          const additions = [];
          for (const [kind,template] of Object.entries(layouts)) {
            if (Object.hasOwn(doc.layouts,kind)) continue;
            for (const field of template.rows) field.id = uid();
            additions.push([kind,template]);
          }
          if (!additions.length) { status.textContent = t("No new templates to copy."); return; }
          doc.layouts = {...doc.layouts,...Object.fromEntries(additions)};
          selectedKind = additions[0][0];
          changed();
        } catch (error) { status.textContent = String(error); }
      }),hint(t("Existing templates are kept. Only missing kinds are copied.")));
    }
    const kinds = [...new Set([...catalog.kinds.keys(),...Object.keys(doc.layouts)])];
    if (!kinds.includes(selectedKind)) selectedKind = kinds[0];
    const kind = selectedKind, layout = Object.hasOwn(doc.layouts,kind) && doc.layouts[kind];
    box.append(picker(t("Note kind") + " · " + (kind ?? "–"),kinds.map(k=>[k,k]),k=>{selectedKind=k;render();}));
    if (!layout) {
      box.append(hint(t("Without a template, notes print as text.")));
      if (kind) box.append(button(t("Create template"),()=>{
        doc.layouts = {...doc.layouts,[kind]:{type:"keyValue",width:30,rows:[{id:uid(),label:t("Title"),from:"title"}]}};
        changed();
      }));
      return;
    }
    const samples = sources.filter(n=>(n.fields.kind ?? n.type)===kind);
    const sample = samples.find(n=>n.id===sampleId) ?? samples[0];
    const mini = col();
    mini.classList.add("ri-sample");
    function refresh() {
      mini.replaceChildren();
      if (!sample) return;
      const result = builderModel({...doc,historyId:null,omit:[],order:["body"],items:[{uid:"sample",noteId:sample.id,children:[]}]},[...lookup.values()]);
      const section = result.model?.sections[0];
      if (section) mini.append(renderBlocks(section.blocks,new Map()));
      else mini.append(hint(t("Hidden or unavailable")));
    }
    const width = input(t("Label width (%)"),String(layout.width));
    width.inputMode = "numeric";
    width.onchange = () => {
      layout.width = Math.max(10,Math.min(90,Math.round(Number(width.value)||30)));
      width.value = String(layout.width); refresh(); void save();
    };
    box.append(row(hint(t("Label width (%)")),width));
    const paths = [...(catalog.kinds.get(kind) ?? ["title","body"])];
    const typical = paths.filter(path => /^(props|section)\./.test(path) && path !== "props.kind" &&
      !internalField(path.slice(6)) && !layout.rows.some(field => field.from === path));
    const insert = button(t("Insert typical rows"),()=>{
      for (const from of typical) layout.rows.push({id:uid(),from,label:from.slice(from.indexOf(".")+1)});
      changed();
    });
    insert.disabled = !typical.length;
    box.append(insert);
    if (layout.rows.some(field => field.from === "body"))
      box.append(hint(t("Body includes all sections. Remove this row to avoid repeating sections shown separately.")));
    layout.rows.forEach((field,i)=>{
      const name = input(t("Row label"),field.label);
      name.oninput = () => {field.label=name.value;refresh();};
      name.onchange = () => {void save();};
      const move = j => {
        if (!layout.rows[j]) return;
        [layout.rows[i],layout.rows[j]]=[layout.rows[j],layout.rows[i]];
        changed();
      };
      const optional = toggleButton(t("Optional"),field.optional,()=>{field.optional=!field.optional;changed();});
      const from = picker(t("Source") + " · " + field.from,paths.map(p=>[p,p]),p=>{field.from=p;changed();});
      box.append(col(name,from,row(optional,button("↑",()=>move(i-1),t("Move up")),button("↓",()=>move(i+1),t("Move down")),
        button("×",()=>{layout.rows.splice(i,1);changed();},t("Remove row")))));
    });
    box.append(row(button(t("Add row"),()=>{layout.rows.push({id:uid(),label:t("Body"),from:"body"});changed();}),
      button(t("Remove template"),()=>{delete doc.layouts[kind];changed();})));
    if (sample) box.append(picker(t("Sample") + " · " + sample.title,samples.map(n=>[n.id,n.title]),id=>{sampleId=id;render();}),mini);
    refresh();
  }
  // NO-388 DOC-PROPS: one document-wide choice, printed under each note's heading.
  function drawProperties(box, sources) {
    box.append(hint(t("Chosen properties print under the heading of every note that has them.")));
    const found = documentPropertyKeys(sources);
    const chosen = Array.isArray(doc.properties) ? doc.properties : [];
    for (const key of chosen) if (!found.has(key)) found.set(key, propLabelOf(key));
    const chips = el("div", { className: "reportit-typechips" });
    for (const [key, name] of found) {
      const chip = button(name, () => {
        doc.properties = chosen.includes(key) ? chosen.filter(k => k !== key) : [...chosen, key];
        changed();
      });
      if (name !== key) chip.title = name + " (" + key + ")";
      chip.dataset.on = chosen.includes(key) ? "yes" : "no";
      chip.setAttribute("aria-pressed", String(chosen.includes(key)));
      chips.append(chip);
    }
    if (!found.size) chips.append(hint(t("None of the notes in this document have a property.")));
    box.append(chips);
  }
  function blockLabels() {
    return {code:t("Code blocks"),mermaid:t("Mermaid diagrams"),compare:t("Code comparison"),query:t("Live lists"),
      image:t("Images"),quote:t("Quotes"),divider:t("Dividers"),table:t("Markdown tables"),task:t("Task lists"),columns:t("Columns")};
  }
  // Existing documents store exclusions. Only the displayed state is inverted.
  function drawProfiles(rulesBox, box, catalog, sources) {
    const card = el("div",{className:"ri-card"},[profileRow]);
    box.append(label(t("Active profile")),card);
    const add = el("button",{type:"button",className:"ri-add-row",textContent:t("+ New profile"),ariaLabel:t("New profile"),onclick:()=>{
      const id = uid();
      doc.profiles[id]={name:t("New profile"),allow:[],rules:[]};
      doc.profile=id; changed();
    }});
    const active = doc.profile && doc.profiles[doc.profile];
    rulesBox.append(label(t("What readers of this profile see")));
    if (!active) {
      card.append(add);
      box.append(hint(t("Hide rows, headings, notes, properties or block types for selected readers.")),hint(t("Full shows everything.")));
      rulesBox.append(hint(t("Choose or create a profile to hide content from its readers.")));
    } else {
      const name = input(t("Profile name"),active.name);
      name.oninput = () => { active.name=name.value; };
      name.onchange = () => { void save(); mountProfile(); };
      const nameRow = row(hint(t("Name")),name);
      nameRow.classList.add("ri-select-row");
      const remove = el("button",{type:"button",className:"ri-add-row ri-danger",textContent:t("Remove profile"),
        onclick:()=>{delete doc.profiles[doc.profile];doc.profile="";changed();}});
      card.append(nameRow,add,remove);
      box.append(hint(t("Hide rows, headings, notes, properties or block types for selected readers.")));
      if (active.legacy) {
        const labels = new Set([...catalog.labels,...active.allow]);
        const chips = el("div",{className:"reportit-typechips"});
        for (const value of labels) {
          const chip = button(value,()=>{
            active.allow = active.allow.includes(value) ? active.allow.filter(v=>v!==value) : [...active.allow,value];
            changed();
          });
          chip.dataset.on = active.allow.includes(value) ? "yes":"no";
          chips.append(chip);
        }
        box.append(chips);
      }
    }
    const rules = active ? (active.rules ??= []) : [];
    const placed = [];
    function collect(items) {
      for (const item of items) {
        if (item.noteId) placed.push(item.noteId);
        collect(item.children);
      }
    }
    collect(doc.items);
    const byId = new Map(sources.map(n=>[n.id,n]));
    const targets = placed.map(id=>byId.get(id)).filter(Boolean);
    const blockNames = blockLabels();
    const fieldNames = documentPropertyKeys(targets);
    // A custom property's own label; plain props keep their saved name.
    const customLabel = name => targets.flatMap(n => Array.isArray(n.fields._customFields) ? n.fields._customFields : [])
      .find(f => f?.key === name && typeof f.label === "string" && f.label.trim())?.label ?? name;
    const labelOf = r => {
      if (r.type==="heading") return t("Heading") + " · " + r.name;
      if (r.type==="property") return t("Note") + " · " + customLabel(r.name) + " = " + r.value;
      if (r.type==="block") return t("Blocks") + " · " + (blockNames[r.block] ?? r.block) + (r.lang ? " · " + r.lang : "");
      if (r.type==="field") return t("Property") + " · " + (fieldNames.get(r.name) ?? propLabelOf(r.name));
      return t("Row") + " · " + r.kind + " · " + (doc.layouts?.[r.kind]?.rows.find(f=>f.id===r.id)?.label ?? r.label);
    };
    // Heading rules match across spelling variants, so they share one switch.
    const keyOf = r => r.type==="heading" ? "heading:" + headingKey(r.name) : labelOf(r);
    const blocksByNote = new Map(sources.map(n=>[n.id,blocksIn(n.body)]));
    const counts = r => targets.filter(n=>{
      if (r.type==="block") return blocksByNote.get(n.id).some(block => blockRuleHides([r],block));
      if (r.type==="field") return Boolean(propertyText(n.fields[r.name]));
      if (r.type==="property") return matchesProperty(n,r);
      if (r.type==="heading") return [...audienceLines(n.body)].some(({heading,content})=>heading && headingKey(content.slice(heading[0].length)) === headingKey(r.name));
      return (n.fields.kind ?? n.type)===r.kind && doc.layouts?.[r.kind]?.rows.some(f=>f.id===r.id);
    }).length;
    const activeKeys = new Map();
    for (const rule of rules) if (!activeKeys.has(keyOf(rule))) activeKeys.set(keyOf(rule),rule);
    const choices = new Map();
    const offer = rule => {
      const key = keyOf(rule);
      if (!choices.has(key)) choices.set(key, activeKeys.get(key) ?? rule);
    };
    // NO-388 BLOCK-HIDE: one rule per "/" menu block type, code also per language found.
    // Per-language code rows follow "Code blocks" directly.
    const languages = new Set(targets.flatMap(n => blocksByNote.get(n.id).filter(b => b.kind === "code" && b.lang).map(b => b.lang)));
    for (const block of BLOCK_KINDS) {
      offer({type:"block",block});
      if (block === "code") for (const lang of [...languages].sort()) offer({type:"block",block:"code",lang});
    }
    for (const name of Array.isArray(doc.properties) ? doc.properties : []) offer({type:"field",name});
    for (const [kind,layout] of Object.entries(doc.layouts ?? {}))
      for (const field of layout.rows) offer({type:"row",kind,id:field.id,label:field.label});
    for (const paths of catalog.kinds.values())
      for (const path of paths) if (path.startsWith("section.")) offer({type:"heading",name:path.slice(8)});
    for (const source of sources) for (const [name,raw] of Object.entries(source.fields)) if (!internalField(name))
      for (const value of Array.isArray(raw)?raw:[raw]) if (["number","boolean","string"].includes(typeof value))
        offer({type:"property",name,value:String(value)});
    // Rules whose target left the document remain available to switch back on.
    for (const rule of activeKeys.values()) offer(rule);
    // NO-388 RULE-GROUPS: three labelled groups. Block rows show their short name;
    // the accessible name keeps the full rule label.
    const adder = el("div",{className:"ri-rule-menu"});
    const groups = [["block",t("Blocks")],["prop",t("Properties")],["rows",t("Rows and headings")]];
    const groupOf = rule => rule.type === "block" ? "block" : ["field","property"].includes(rule.type) ? "prop" : "rows";
    for (const [id,name] of groups) {
      const members = [...choices.entries()].filter(([,rule]) => groupOf(rule) === id);
      if (!members.length) continue;
      const list = el("div",{className:"ri-card reportit-typechips"});
      for (const [key,rule] of members) {
        const full = labelOf(rule);
        const shown = rule.type === "block" ? (blockNames[rule.block] ?? rule.block) + (rule.lang ? " · " + rule.lang : "") : full;
        const inherited = rule.type==="block" && rule.lang && activeKeys.has(keyOf({type:"block",block:rule.block}));
        const on = !inherited && !activeKeys.has(key);
        const count = counts(rule);
        const matches = hint(count === 1 ? t("{count} match",{count}) : t("{count} matches",{count}));
        if (!count) matches.dataset.empty = "yes";
        const line = el("button",{type:"button",className:"reportit-chip ri-switch ri-choice",title:full,ariaLabel:full,onclick:()=>{
          if (!on) active.rules = rules.filter(r => keyOf(r) !== key);
          else rules.push(rule);
          changed();
        }},[el("span",{className:"ri-choice-name",textContent:shown}),matches]);
        line.disabled = !active || !!inherited;
        line.setAttribute("aria-pressed",String(on));
        line.dataset.on = on ? "yes" : "no";
        list.append(line);
      }
      adder.append(el("h4",{className:"ri-rule-group",textContent:name}),list);
    }
    rulesBox.append(adder,hint(t("Orange means no matches in this document.")));
  }
  function drawParts(group) {
    for (const [k,name] of [["subtitle",t("Subtitle")],["version",t("Version override")],["date",t("Date")]]) {
      const field = input(name, doc[k] ?? "");
      field.onchange = () => { doc[k] = field.value.trim(); void save(); };
      group.append(col(hint(name),field));
    }
    const depth = doc.depth ?? 12;
    const setDepth = n => { doc.depth = Math.min(12, Math.max(1,n)); changed(); };
    group.append(row(hint(t("Contents depth")),button("−",()=>setDepth(depth-1)),hint(String(depth)),button("+",()=>setDepth(depth+1))));
    if (view===4) {
      const links = toggleButton(t("Clickable contents in PDF"),doc.pdfLinks!==false,()=>{
        doc.pdfLinks = doc.pdfLinks===false; changed();
      });
      links.classList.add("ri-switch");
      links.textContent=t("Clickable contents in PDF");
      group.append(row(links));
    }
    const names = {cover:t("Cover"),contents:t("Contents"),history:t("Change history"),body:t("Body")};
    const order = doc.order ??= [...documentParts];
    doc.omit ??= [];
    order.forEach((part,i) => {
      const toggle = button(names[part], () => {
        doc.omit = doc.omit.includes(part) ? doc.omit.filter(p=>p!==part) : [...doc.omit,part];
        changed();
      });
      toggle.dataset.on = doc.omit.includes(part) ? "no" : "yes";
      toggle.classList.add("ri-switch");
      toggle.setAttribute("aria-pressed", String(toggle.dataset.on === "yes"));
      const move = j => {
        if (!order[j]) return;
        [order[i],order[j]] = [order[j],order[i]];
        changed();
      };
      group.append(row(toggle,button("↑",()=>move(i-1),t("Move up")),button("↓",()=>move(i+1),t("Move down"))));
    });
    historyPane.replaceChildren(label(t("Change history")),hint(t("Version, date, author, comment. The last row supplies the cover version.")),
      button(describe === "history" ? t("Cancel") : t("Choose the history note"), () => {
        describe = describe === "history" ? null : "history"; render();
      }));
    if (doc.historyId) {
      const chosen = lookup.get(doc.historyId);
      const history = row(hint(chosen?.title ?? t("Missing note")),button(t("Detach"),()=>{delete doc.historyId; changed();}));
      if (!chosen) history.dataset.missing = "yes";
      historyPane.append(history);
    }

  }
  function drawTree(items, depth = 1) {
    items.forEach((item, index) => {
      const num = numbering.get(item.uid);
      const note = lookup.get(item.noteId);
      const missing = item.noteId && !note;
      const title = item.chapter ? input(t("Chapter"), item.label) : el("strong", { textContent: note?.title ?? item.label });
      if (item.chapter) title.onchange = () => { item.label = title.value.trim() || t("Chapter"); void save(); };
      const hidden = num == null && !missing && doc.profile && !item.hidden && doc.profiles?.[doc.profile];
      const position = hidden ? t("Hidden in profile {name}", {name:hidden.name || doc.profile}) : num ?? "–";
      const number = hint(position);
      number.classList.add("ri-num");
      const entry = col(row(number, title));
      entry.classList.add("ri-entry");
      entry.classList.toggle("ri-chapter", !!item.chapter);
      // NO-390: indent the content, not the row, so the hairlines stay full width.
      entry.style.setProperty("--ri-depth", String(depth - 1));
      if (item.noteId) {
        if (!numbers.has(item.noteId)) numbers.set(item.noteId, []);
        numbers.get(item.noteId).push(position || t("Unnumbered"));
        if (missing) { entry.dataset.missing = "yes"; entry.append(hint(t("Missing note. Restore it or remove the placement before exporting."))); }
        else if (item.chapter) entry.append(hint(note.title));
      }
      const controls = row();
      for (const [glyph, action, name] of [["↑",-1,t("Move up")],["↓",1,t("Move down")],["→","indent",t("Indent")],["←","outdent",t("Outdent")]]) {
        controls.append(button(glyph, () => { movePlacement(doc.items,item.uid,action); changed(item.uid); }, name));
      }
      const numbered = num == null ? item.numbered !== false : !!num;
      const toggle = button(numbered ? t("Numbered") : t("Unnumbered"), () => { item.numbered = !numbered; changed(); });
      toggle.setAttribute("aria-pressed", String(numbered));
      controls.append(toggle);
      if (item.chapter) {
        const diagram = toggleButton(t("Chain diagram"),item.diagram,()=>{ item.diagram = !item.diagram; changed(); });
        controls.append(diagram);
      }
      if (num == null && !missing) entry.dataset.excluded = "yes";
      if (item.chapter) controls.append(button(describe === item ? t("Cancel") : t("Description note"), () => {
        describe = describe === item ? null : item; render();
      }));
      if (item.chapter && item.noteId) controls.append(button(t("Detach"), () => { delete item.noteId; changed(); }));
      controls.append(button("×", () => { items.splice(index,1,...item.children); describe = null; changed((items[index] ?? items[index-1])?.uid); }, t("Remove placement")));
      for(const b of controls.children) if(b.textContent.length===1) b.textContent=b.title;
      const menu=el("details",{className:"ri-actions"},[el("summary",{textContent:"⋯",ariaLabel:t("Actions")}),controls]);
      menu.onkeydown=e=>{if(e.key==="Escape"){menu.open=false;menu.firstChild.focus();}};
      entry.firstChild.prepend(el("span",{className:"ri-grip",textContent:"⠿",title:t("Drag to reorder")}));
      entry.firstChild.append(menu);
      dragFrom(entry, {uid:item.uid});
      dropAt(entry,item.uid);
      tree.append(entry);
      drawTree(item.children, depth + 1);
    });
  }
  function example() {
    const samples = [
      [t("Sky survey"), t("Record the cloud cover.")],
      [t("Rain gauge"), t("Read the gauge at noon.")],
    ].map(([title,content]) => ({id:uid(), type:"note", title, content, props:{kind:"job"}}));
    const children = samples.map(note => ({uid:uid(),noteId:note.id,label:note.title,children:[]}));
    return create({title:t("Weather journal"),samples,items:[{uid:uid(),chapter:true,label:t("Observations"),children}]});
  }
  async function migrate(id) {
    panel.inert=true;
    try {
      const rows = await context.data.objects.query({limit:5000});
      const root = rows.find(n=>n.id===id);
      if (!root) throw Error(t("Missing note"));
      const result = importDocument(root,rows);
      if (result.diagnostics.length) {
        diagnostics.replaceChildren(label(t("Import stopped")), ...result.diagnostics.map(d=>
          hint(warningText(d))));
        return;
      }
      updateNotes(rows);
      // Deterministic identity also prevents simultaneous imports on two clients.
      const bytes = await crypto.subtle.digest("SHA-256",new TextEncoder().encode(id));
      const target = "doc:import-" + [...new Uint8Array(bytes)].map(b=>b.toString(16).padStart(2,"0")).join("");
      await open(target,result.doc);
      if (failed || key!==target || !version) return;
      const offer = col(hint(t("Imported. You can delete these notes yourself if no other document uses them.")),
        ...result.configs.map(original => hint(original.title)),
        button(t("Dismiss"),()=>offer.remove()));
      diagnostics.replaceChildren(offer);
    } catch (error) {status.textContent=String(error);}
    finally {panel.inert=false;}
  }
  function welcome(name) {
    const title = () => name.value.trim() || t("Untitled");
    editor.replaceChildren(label(t("New document")),
      hint(t("A document arranges notes into chapters. The text stays in your notes.")),
      hint(t("Choose the order here. ReportIt saves it automatically and builds a printable preview.")),
      name,row(button(t("Create"),()=>create({title:title(),items:[]})),
        button(t("+ Empty chapter"),()=>create({title:title(),items:[{uid:uid(),chapter:true,label:t("Chapter"),children:[]}]}))),
      button(t("Start with an example"),example),
      hint(t("The weather journal includes two sample observations saved only in ReportIt.")));
    const legacy = group(t("Document notes · Experimental"));
    legacy.append(hint(t("Import once. References become full repeats. The original notes stay in place.")));
    for (const n of lookup.values()) {
      if (n.type!=="note" || documentSource(n).fields.reportit!=="document") continue;
      const saved = imported.get(n.id);
      legacy.append(button((saved ? t("Open imported document") : t("Import")) + " · " + n.title,
        ()=>saved ? open(saved) : migrate(n.id)));
    }
    editor.append(legacy);
  }
  function render() {
    if (disposed) return;
    const standalone=panel.contains(status);
    profileControl?.dispose();
    profileControl=undefined;
    generate.hidden = !doc || panel.hidden;
    panel.replaceChildren();
    if(standalone) panel.append(status,generate);
    panel.classList.toggle("ri-library",!doc);
    generate.disabled = !doc?.items.length || failed;
    options.replaceChildren();

    const storage = el("details",{},[el("summary",{textContent:t("Where is this saved?")}),
      hint(t("Documents are stored in plugin data, included in backups and synced when sync is enabled."))]);
    options.append(storage);
    if (!doc) {
      library.replaceChildren(label(t("Documents")));
      if (!records.size) library.append(hint(t("No documents yet")));
      const name = input(t("Document title"));
      welcome(name);
      panel.append(library,editor,options,diagnostics);
      for (const [id,title] of records) library.append(button(title || t("Document unavailable"), () => open(id)));
      return;
    }
    const name = input(t("Document title"), doc.title || t("Untitled"));
    name.onchange = () => { doc.title = name.value.trim() || t("Untitled"); name.value = doc.title; void save(); };
    // NO-390: the library is opened by a select-like picker, not a small outline button.
    const documentsButton=button(t("Documents"), async () => { await pending; if (!failed) void open(null); });
    documentsButton.classList.add("ri-picker");
    documentsButton.append(icon("chevron"));
    const trigger = button("⋯",()=>{},t("Actions"));
    const menu = el("div",{className:"ri-document-menu",popover:"auto"});
    const manage = el("div",{className:"ri-manage"},[trigger,menu]);
    const tools = row(documentsButton,manage);
    trigger.popoverTargetElement = menu;
    function closeMenu() {
      menu.hidePopover();
      trigger.focus({preventScroll:true});
    }
    const rename = button(t("Rename"),()=>{
      closeMenu();
      if (view) navigate(0);
      panel.querySelector(".ri-title").select();
    });
    const duplicate = button(t("Duplicate"),()=>{
      closeMenu();
      void create({...structuredClone(doc), importId:undefined, title:doc.title+" · "+t("Copy")});
    });
    const remove = button(t("Delete"),()=>{
      const cancel = button(t("Cancel"),closeMenu);
      menu.replaceChildren(hint(t("Delete this document? Notes stay unchanged.")),cancel,
        button(t("Delete document"), async () => {
          closeMenu();
          panel.inert = true;
          await write(async () => { await data.delete(key,{expectedVersion:version}); records.delete(key); if(doc.importId) imported.delete(doc.importId); });
          panel.inert = false;
          if (!failed) await open(null);
        }));
      cancel.focus();
    });
    menu.onbeforetoggle = event=>{
      if (event.newState !== "open") return;
      panel.querySelectorAll("details[open].ri-actions").forEach(d=>d.open=false);
      menu.replaceChildren(rename,duplicate,remove);
    };
    keepPlaced(menu,()=>{
      const rect = trigger.getBoundingClientRect();
      menu.style.right = Math.max(8,innerWidth-rect.right)+"px";
      menu.style.top = Math.min(innerHeight-190,rect.bottom+5)+"px";
    });
    menu.ontoggle = ()=>{ if (menu.matches(":popover-open")) rename.focus(); };
    menu.onkeydown = e=>{
      if (e.key==="Escape") { e.preventDefault(); closeMenu(); }
      if (["ArrowDown","ArrowUp"].includes(e.key)) {
        e.preventDefault();
        const buttons = [...menu.querySelectorAll("button")];
        buttons[(buttons.indexOf(e.target)+(e.key==="ArrowDown"?1:-1)+buttons.length)%buttons.length].focus();
      }
    };
    const chapter = button(t("+ Add chapter"), () => { doc.items.push({uid:uid(),chapter:true,label:t("Chapter"),children:[]}); changed(doc.items.at(-1).uid); });
    tree.replaceChildren();
    numbers.clear();
    numbering.clear();
    builderModel(doc, [...lookup.values()], [], numbering);
    drawTree(doc.items);
    const end = hint(t("Drop here to append"));
    dropAt(end);
    tree.append(end);
    doc.profiles ??= {};
    doc.omit ??= [];
    name.classList.add("ri-title");
    tools.classList.add("ri-side");
    const heading=el("div",{className:"ri-heading"},[mark(DOC_ICONS[view]),view?el("strong",{className:"ri-title",textContent:views[view]}):name,tools,
      el("span",{className:"rp-note ri-sub",textContent:t("Documents")+" / "+doc.title+"  ·  "+t("{count} notes",{count:numbers.size})})]);
    panel.append(heading,navigation(views,view,navigate));
    if(!view || view===1) mountProfile();
    if(!view){
      const contents=toggleButton(t("Table of contents"),!doc.omit.includes("contents"),()=>{
        doc.omit=doc.omit.includes("contents")?doc.omit.filter(p=>p!=="contents"):[...doc.omit,"contents"];changed();
      });
      contents.textContent=t("Table of contents");
      contents.classList.add("ri-switch");
      // NO-390: chosen properties as a pill with the count when collapsed; one shows its name.
      const chosen=Array.isArray(doc.properties)?doc.properties:[];
      const placedFields=documentPropertyKeys(notes.filter(note=>numbers.has(note.id)).map(documentSource));
      const valueText=!chosen.length?t("None"):chosen.length===1?(placedFields.get(chosen[0])??propLabelOf(chosen[0])):t("{count} chosen",{count:chosen.length});
      const propertiesRow=el("button",{type:"button",className:"ri-link-row",ariaLabel:t("Properties")+" · "+chosen.length,onclick:()=>navigate(2)},
        [el("span",{textContent:t("Properties")}),el("span",{className:"ri-pill"},[textNode(valueText),icon("next")])]);
      profileRow.classList.add("ri-select-row");
      const output=col(profileRow,propertiesRow,contents);
      const profile = doc.profiles[doc.profile];
      if (profile?.rules?.length) {
        const blocks = blockLabels();
        const hidden = profile.rules.map(r=>{
          if (r.type==="block") return [blocks[r.block] ?? r.block,r.lang].filter(Boolean).join(" · ");
          if (r.type==="field") return placedFields.get(r.name) ?? propLabelOf(r.name);
          if (r.type==="property") return (placedFields.get(r.name) ?? r.name)+" = "+r.value;
          return r.name ?? r.label ?? r.kind;
        });
        const summary = hint(t("{profile} hides {items}",{profile:profile.name,items:hidden.join(", ")}));
        summary.classList.add("ri-hidden-summary");
        summary.title = summary.textContent;
        profileRow.after(summary);
      }
      output.classList.add("ri-output");
      chapter.className="ri-add-row";
      tree.append(chapter);
      editor.replaceChildren(label(t("Document outline")),tree,label(t("Output")),output);
      drawLibrary();
      panel.append(library,editor);
    }else{
      const pane=view===5 ? historyPane : el("section");
      if(view===4 || view===5) drawParts(pane);
      if(view===4) pane.append(cover);
      if(view<=3){
        const placed=notes.filter(note=>numbers.has(note.id));
        const sources=placed.map(documentSource);
        if(view===1){
          const rulesBox=col(), manage=col();
          drawProfiles(rulesBox,manage,settingsCatalog(placed),sources);
          pane.classList.add("ri-profile");
          pane.append(rulesBox,manage);
        }
        if(view===2) drawProperties(pane,sources);
        if(view===3) drawTemplates(pane,settingsCatalog(placed),sources);
      }
      if(describe==="history") drawLibrary();
      if(describe==="history") panel.append(library);
      else pane.classList.add("ri-wide");
      pane.classList.add("ri-pane");
      panel.append(pane);
    }
    panel.append(diagnostics);
  }
  async function build(rows, logos) {
    await pending;
    if (failed) return;
    updateNotes(rows);
    render();
    const result = builderModel(doc, [...lookup.values()], logos);
    const warnings = result.diagnostics.filter(d=>d.code !== "mention" && (!doc.profile || !result.model));
    diagnostics.replaceChildren(...warnings.map(d => hint(warningText(d))));
    if (result.diagnostics.some(d=>d.code === "mention"))
      diagnostics.append(hint(t("Some lines were hidden because they mention a hidden note.")));
    return result;
  }
  return { panel, generate, cover, hasDocument:()=>!!doc,back:async()=>{await pending;if(!failed)open(null);}, diagnostics, status, build, showList, settings: { dispose() { profileControl?.dispose(); disposed = true; } } };
}

// Read-only settings forms. Keep entries in arrays so a duplicate name
// never overwrites an earlier entry before validation can report it.
export function settingsCatalog(notes) {
  const kinds = new Map(), labels = new Set(), targets = [];
  for (const note of notes) {
    const source = documentSource(note);
    const { fields, body } = source;
    if (["template", "document"].includes(fields.reportit)) {
      targets.push({ id: note.id, title: note.title, key: fields.reportit === "template" ? "layouts" : "profiles" });
      continue;
    }
    const kind = fields.kind ?? note.type ?? "note";
    if (typeof fields.audience === "string" && fields.audience.trim()) labels.add(fields.audience);
    if (fields.assets && typeof fields.assets === "object" && !Array.isArray(fields.assets)) {
      for (const label of Object.values(fields.assets)) {
        if (typeof label === "string" && label.trim()) labels.add(label);
      }
    }
    for (const { label, rest } of audienceLines(body)) {
      if (label && !invalidAudienceMarker(rest)) labels.add(label);
    }
    if (typeof kind !== "string" || !kind.trim()) continue;
    if (!kinds.has(kind)) kinds.set(kind, new Set(["title", "body"]));
    const paths = kinds.get(kind);
    for (const key of Object.keys(fields)) if (mappedPath.test("props." + key)) paths.add("props." + key);
    for (const { match } of sectionLines(body)) {
      if (match) {
        const heading = match[2].trim().replace(/\s*\{\s*audience\s*:[^{}]*\}$/i, "").trim();
        if (heading) paths.add("section." + heading);
      }
    }
  }
  return { kinds, labels, targets };
}

function settingsLines(note, key) {
  const header = /^---\n([\s\S]*?)\n---(?:\n|$)/.exec(documentMarkdown(note.content).replace(/\r\n?/g, "\n").trim());
  return header ? header[1].split("\n").filter(line => line.split(":", 1)[0].trim() === key) : [];
}

// JSON.parse keeps only the last duplicate key. Reject duplicates in an
// already parsed settings line before the form can copy a lossy replacement.
function repeatedSettingKey(line) {
  const scopes = [];
  for (const token of line.matchAll(/"(?:\\.|[^"\\])*"\s*:?|[{}]/g)) {
    const text = token[0];
    if (text === "{") scopes.push(new Set());
    else if (text === "}") scopes.pop();
    else if (text.endsWith(":") && scopes.length) {
      const key = JSON.parse(text.slice(0, -1));
      const scope = scopes.at(-1);
      if (scope.has(key)) return true;
      scope.add(key);
    }
  }
  return false;
}

export function settingsDraft(note, key) {
  const { fields, errors } = documentSource(note);
  const template = key === "layouts";
  const data = Object.hasOwn(fields, key) ? fields[key] : {};
  const record = value => value !== null && typeof value === "object" && !Array.isArray(value);
  const unsupported = (value, keys) => !record(value) || Object.keys(value).some(k => !keys.includes(k));
  const lines = settingsLines(note, key);
  if (fields.reportit !== (template ? "template" : "document") || errors.length || !record(data) ||
      lines.length > 1 || (lines.length && repeatedSettingKey(lines[0]))) return { error: t("Check the note type, JSON and duplicate settings lines.") };
  const entries = [];
  for (const [name, value] of Object.entries(data)) {
    const badShape = template
      ? unsupported(value, ["type", "width", "diagram", "rows"]) || !Array.isArray(value.rows) ||
        value.rows.some(row => unsupported(row, ["label", "from", "format", "optional"]))
      : unsupported(value, ["allow", "unknown", "omitted"]) || !Array.isArray(value.allow);
    if (badShape) return { error: t("Unsupported keys or structure. Edit this entry in the note.") + " " + name };
    entries.push({ name, value: structuredClone(value) });
  }
  if (template) return { key, entries };
  // Retain original choices even after toggling a label off in this draft.
  const savedLabels = new Set(entries.flatMap(({ value }) => value.allow)
    .filter(label => typeof label === "string" && label.trim()));
  return { key, entries, active: fields.profile, savedLabels };
}

export function validateSettings(draft, catalog) {
  const errors = new Map(), data = [];
  const { key, entries, active } = draft;
  const required = t("Required");
  const invalid = t("Invalid value");
  const named = value => typeof value === "string" && value.trim() && !/[\r\n]/.test(value);
  if (!entries.length) errors.set("entries", required);
  if (active && !entries.some(entry => entry.name === active)) {
    errors.set("active", t("Keep the selected profile or change profile in the note first.") + " " + active);
  }
  for (const [i, { name, value }] of entries.entries()) {
    const check = (field, condition, message = invalid) => {
      if (!condition) errors.set(i + "." + field, message);
    };
    check("name", named(name), required);
    if (entries.some((other, j) => j !== i && name === other.name)) check("name", false, t("Duplicate name"));
    if (key === "layouts") {
      const paths = catalog.kinds.get(name);
      if (named(name) && !paths) check("name", false, t("No notes of this kind"));
      check("type", value.type === "keyValue", t("Only keyValue is supported"));
      const width = value.width;
      const validWidth = width === undefined || (["string", "number"].includes(typeof width) &&
        /^\d+(?:\.\d+)?$/.test(String(width)) && Number(width) >= 10 && Number(width) <= 90);
      check("width", validWidth, t("Enter a percentage from 10 to 90"));
      check("diagram", value.diagram === undefined || typeof value.diagram === "boolean");
      check("rows", value.rows.length > 0, t("Add a row"));
      for (const [j, row] of value.rows.entries()) {
        const prefix = "rows." + j + ".";
        check(prefix + "label", named(row.label), required);
        check(prefix + "from", typeof row.from === "string" && mappedPath.test(row.from) &&
          paths?.has(row.from), t("Choose a field present on this kind of note"));
        check(prefix + "format", row.format === undefined || mappedFormats.includes(row.format));
        check(prefix + "optional", row.optional === undefined || typeof row.optional === "boolean");
      }
      data.push([name, width === undefined || !validWidth ? value : { ...value, width: Number(width) }]);
    } else {
      check("allow", value.allow.length && new Set(value.allow).size === value.allow.length &&
        value.allow.every(label => catalog.labels.has(label) || draft.savedLabels?.has(label)), t("Choose existing labels once each"));
      check("unknown", value.unknown === undefined || ["block", "include"].includes(value.unknown));
      check("omitted", value.omitted === undefined || ["box", "drop"].includes(value.omitted));
      data.push([name, value]);
    }
  }
  return { errors, line: errors.size ? "" : key + ": " + JSON.stringify(Object.fromEntries(data)) };
}

export function settingsApplied(note, key, line) {
  if (!note || !line) return false;
  const lines = settingsLines(note, key);
  return lines.length === 1 && lines[0] === line && !settingsDraft(note, key).error;
}

// The last copied line survives leaving the plugin to paste into a note.
// Keep it in memory only, scoped to the source ID and the setting.
let pendingSetting = null;

function settingsEditor(context) {
  const box = (className, ...children) => el("div", { className }, children);
  const stack = (...children) => box("reportit-col", ...children);
  const bar = (...children) => box("reportit-bulkrow", ...children);
  const note = textContent => el("p", { className: "rp-note", textContent });
  const button = (textContent, onclick, className = "reportit-bulk") =>
    el("button", { type: "button", className, textContent, onclick });
  const root = el("details", { className: "reportit-settings" }, [
    el("summary", { textContent: t("Edit templates and profiles") }),
  ]);
  const body = box("reportit-col reportit-settings-body");
  const targets = bar(), form = stack(), receipt = stack();
  root.append(body);
  body.append(targets, receipt, form);
  let disposed = false, catalog, selected, draft, revision = 0;
  const controls = [], errors = new Map();
  function clearForm() {
    for (const control of controls.splice(0)) control.dispose();
    errors.clear();
    form.replaceChildren();
  }
  function showReceipt() {
    receipt.replaceChildren();
    const pending = pendingSetting;
    if (!pending) return;
    const message = note("");
    message.role = "status";
    const check = button(t("Check applied"), async () => {
      check.disabled = true;
      try {
        const current = await context.data.objects.get(pending.id);
        const matches = settingsApplied(current, pending.key, pending.line);
        message.textContent = matches ? t("Applied. The note matches the copied line.") : t("Not applied. Check the note and the pasted line.");
      } catch {
        message.textContent = t("Could not read the note.");
      } finally { check.disabled = false; }
    });
    receipt.append(note((pending.manual ? t("Manual copy") : t("Last copied")) + " · " + pending.title + " · " + pending.key),
      bar(button(t("Open note"), () => context.ui.openObject(pending.id)), check,
        button(t("Dismiss"), () => { pendingSetting = null; showReceipt(); })), message);
  }
  const output = el("pre", { className: "reportit-setting-line" });
  const status = note("");
  status.role = "status";
  const copy = button(t("Copy"), async () => {
    const { line } = validateSettings(draft, catalog);
    if (!line) return;
    const pending = { id: selected.id, title: selected.title, key: draft.key, line };
    copy.disabled = true;
    try {
      await navigator.clipboard.writeText(line);
      pendingSetting = pending;
      if (!disposed) { showReceipt(); status.textContent = t("Copied. Paste the line into the source note."); }
    } catch {
      status.textContent = t("Clipboard unavailable. Select and copy the line manually.");
      // Manual copies must be checkable too, without claiming clipboard success.
      pendingSetting = { ...pending, manual: true };
      if (!disposed) showReceipt();
    } finally { copy.disabled = output.hidden; }
  }, "reportit-generate");
  function validate() {
    const result = validateSettings(draft, catalog);
    for (const [path, message] of errors) message.textContent = result.errors.get(path) ?? "";
    copy.disabled = output.hidden = !result.line;
    output.textContent = result.line;
    status.textContent = "";
  }
  function error(path) {
    const message = el("p", { className: "reportit-setting-error", role: "alert" });
    errors.set(path, message);
    return message;
  }
  function field(path, label, control) {
    return box("reportit-setting", el("span", { textContent: label }), control, error(path));
  }
  function input(path, label, value, update, placeholder = "") {
    const control = el("input", { type: "text", className: "reportit-title-input",
      value: String(value ?? ""), ariaLabel: label, placeholder });
    control.oninput = () => { update(control.value); validate(); };
    return field(path, label, control);
  }
  function picker(path, label, value, choices, update) {
    const mount = box("reportit-select-mount");
    const options = choices.map(([value, label]) => ({ value, label }));
    if (typeof value !== "string") value = "";
    if (value && !options.some(o => o.value === value)) options.unshift({ value, label: value, disabled: true });
    controls.push(context.ui.mountSelect(mount, {
      ariaLabel: label, value, options, placeholder: t("Choose…"),
      onChange: next => { update(next); render(); },
    }));
    return field(path, label, mount);
  }
  function toggle(path, label, object, key) {
    const chip = button(label, () => { object[key] = object[key] !== true; render(); }, "reportit-chip");
    chip.dataset.on = object[key] === true ? "yes" : "no";
    chip.setAttribute("aria-pressed", String(object[key] === true));
    return box("reportit-setting", chip, error(path));
  }
  function remove(items, index) {
    return button(t("Remove"), () => { items.splice(index, 1); render(); });
  }
  function layoutCard(card, entry, prefix) {
    const layout = entry.value;
    const kinds = [...catalog.kinds.keys()].sort().map(kind => [kind, kind]);
    card.append(box("reportit-settings-grid",
      picker(prefix + "name", t("Note kind"), entry.name, kinds, value => { entry.name = value; }),
      picker(prefix + "type", t("Layout type"), layout.type, [["keyValue", "keyValue"]], value => { layout.type = value; }),
      input(prefix + "width", t("Label width (%)"), layout.width, value => { layout.width = value; }, t("Default (20)")),
      toggle(prefix + "diagram", t("Diagram"), layout, "diagram")));
    const paths = [...(catalog.kinds.get(entry.name) ?? [])].map(path =>
      [path, path === "title" ? t("Title") : path === "body" ? t("Body") : path]);
    const formats = [["text", t("Text")], ["list", t("List")], ["date", t("Date")]];
    for (const [index, row] of layout.rows.entries()) {
      const key = prefix + "rows." + index + ".";
      const move = delta => {
        const next = index + delta;
        [layout.rows[index], layout.rows[next]] = [layout.rows[next], row];
        render();
      };
      const up = button(t("Move up"), () => move(-1));
      const down = button(t("Move down"), () => move(1));
      up.disabled = index === 0;
      down.disabled = index + 1 === layout.rows.length;
      card.append(box("reportit-col reportit-field-row",
        box("reportit-settings-grid",
          input(key + "label", t("Row label"), row.label, value => { row.label = value; }),
          picker(key + "from", t("Source field"), row.from, paths, value => { row.from = value; }),
          picker(key + "format", t("Format"), row.format ?? "text", formats, value => { row.format = value; }),
          toggle(key + "optional", t("Optional"), row, "optional")),
        bar(note(String(index + 1)), up, down, remove(layout.rows, index))));
    }
    card.append(error(prefix + "rows"), bar(button(t("Add row"), () => {
      layout.rows.push({ label: "", from: "", format: "text", optional: false });
      render();
    })));
  }
  function profileCard(card, entry, prefix) {
    const value = entry.value;
    const chips = bar();
    for (const label of new Set([...catalog.labels, ...draft.savedLabels, ...value.allow])) {
      const active = value.allow.includes(label);
      const caption = catalog.labels.has(label) ? label : String(label) + " · " + t("Not found on notes");
      const chip = button(caption, () => {
        if (active) value.allow = value.allow.filter(l => l !== label);
        else value.allow.push(label);
        render();
      }, "reportit-chip");
      chip.dataset.on = active ? "yes" : "no";
      chip.setAttribute("aria-pressed", String(active));
      chips.append(chip);
    }
    if (!chips.childElementCount) chips.append(note(t("Add audience labels to source notes first.")));
    card.append(box("reportit-settings-grid",
      input(prefix + "name", t("Profile name"), entry.name, name => { entry.name = name; }),
      picker(prefix + "unknown", t("Unlabelled notes"), value.unknown ?? "include",
        [["block", t("Block")], ["include", t("Include")]], next => { value.unknown = next; }),
      picker(prefix + "omitted", t("Excluded steps"), value.omitted ?? "box",
        [["box", t("Neutral box")], ["drop", t("Drop")]], next => { value.omitted = next; })),
      field(prefix + "allow", t("Allowed labels"), chips));
  }
  function render() {
    clearForm();
    const template = draft.key === "layouts";
    form.append(el("h3", { className: "reportit-col-head", textContent: selected.title }),
      note(template ? t("Only keyValue layouts and fields found on notes of each kind are available. This form cannot edit note bodies, styles or custom layouts.")
        : t("Labels come from notes, markers, assets and saved profiles. Edit the default profile and source labels in the notes.")));
    draft.entries.forEach((entry, i) => {
      const card = box("reportit-col reportit-settings-card");
      if (template) layoutCard(card, entry, i + ".");
      else profileCard(card, entry, i + ".");
      card.append(bar(button(template ? t("Remove layout") : t("Remove profile"), () => {
        draft.entries.splice(i, 1); render();
      })));
      form.append(card);
    });
    form.append(error("entries"), error("active"), bar(button(template ? t("Add layout") : t("Add profile"), () => {
      draft.entries.push({ name: "", value: template ? { type: "keyValue", width: 20, rows: [] }
        : { allow: [], unknown: "block", omitted: "box" } });
      render();
    })), note(t("Replace the matching settings line between the two --- lines. If absent, insert it there. Return here to check the last copied line.")),
    output, bar(copy, status));
    validate();
  }
  async function open(target) {
    const request = ++revision;
    clearForm();
    selected = target;
    for (const chip of targets.children) chip.dataset.on = chip.dataset.id === String(target.id) ? "yes" : "no";
    try {
      const source = await context.data.objects.get(target.id);
      if (disposed || request !== revision) return;
      if (!source) throw new Error();
      draft = settingsDraft(source, target.key);
      if (draft.error) form.append(note(draft.error));
      else render();
    } catch { if (!disposed && request === revision) form.append(note(t("Could not read the note."))); }
  }
  root.ontoggle = async () => {
    if (!root.open || disposed) return;
    showReceipt();
    if (catalog) return;
    try {
      catalog = settingsCatalog(await context.data.objects.query({ limit: 5000 }));
      if (disposed) return;
      targets.replaceChildren();
      for (const target of catalog.targets) {
        const label = target.key === "layouts" ? t("Template") : t("Profiles");
        const chip = button(label + " · " + target.title, () => open(target), "reportit-chip");
        chip.dataset.id = target.id;
        targets.append(chip);
      }
      if (!targets.childElementCount) targets.append(note(t("Create a template or document note first.")));
    } catch { targets.append(note(t("Could not read the note."))); }
  };
  return { root, dispose() { disposed = true; clearForm(); } };
}
