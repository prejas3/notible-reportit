/**
 * ReportIt — assemble chosen workspace objects into one uniform report and
 * print it to PDF.
 *
 * The plugin never edits a source object. It reads their titles and `content`
 * (markdown), lays them out as a coherent document — cover, table of contents,
 * one section per object, consistent typography — and prints it. Output is a
 * PDF via `window.print()`; nothing is written back to the workspace.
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
  if (node.type === "hardBreak") return "\n";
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
export function renderMarkdown(md) {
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
      blocks.push({ kind: "quote", blocks: renderMarkdown(inner.join("\n")) });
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
        items.push({ inline: parseInline(content), checked });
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
    const startsBlock = (s) => isBlank(s) || /^(#{1,6}\s|\s*>|\s*(`{3,}|~{3,}))/.test(s) || !!listMatch(s) || /^\s*([-*_])(\s*\1){2,}\s*$/.test(s) || standaloneImage(s);
    const para = [];
    while (i < lines.length && !startsBlock(lines[i]) && !tableStart(i)) {
      para.push(lines[i].trim());
      i += 1;
    }
    blocks.push({ kind: "para", inline: parseInline(para.join(" ")) });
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
      const width = Number(svg.match(/viewBox="[\d.-]+ [\d.-]+ ([\d.]+) /)?.[1]);
      if (width > 0) img.style.width = `${width}px`;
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
        if (block.align?.[c] && block.align[c] !== "left") cell.style.textAlign = block.align[c];
        return cell;
      }));
      frag.append(el("table", { className: "rp-table" }, [
        el("thead", {}, [row(block.head ?? [], "th")]),
        el("tbody", {}, (block.rows ?? []).map((cells) => row(cells, "td"))),
      ]));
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
  for (const part of model.parts ?? ["cover", "contents", "body"]) {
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
            propsList.append(el("dt", { textContent: p.label }), el("dd", { textContent: p.value }));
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
            // A picture, not text: never split; CSS caps its height to one sheet.
            if (!place(block)) {
              keepHeadings();
              if (!place(block)) newPage("case").append(block);
            }
          } else if (block.tagName === "TABLE" && block.tBodies[0]?.rows.length) {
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
        pageFlow,
        footerAlign: footerAlignValue,
        pageNumbers: pageNumbers.checked,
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
        renderPool();
      });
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
    const typeDetails = el("details", { className: "reportit-type-filter" }, [el("summary", { textContent: t("Types") }), typeChips]);
    filterBar.append(searchInput, containerMount, tagMount, typeDetails);
    const poolCount = el("span", { className: "reportit-count" });
    poolCol.append(
      el("h3", { className: "reportit-col-head reportit-pool-head" }, [textNode(t("Choose content")), poolCount]),
      filterBar,
    );

    const poolList = el("div", { className: "reportit-list" });
    const selectAll = el("input", { type: "checkbox", className: "nb-check" });
    const selectAllText = el("span", { textContent: t("Select all results") });
    poolCol.append(el("label", { className: "reportit-select-all" }, [selectAll, selectAllText]), poolList);
    const clearBtn = el("button", { type: "button", className: "reportit-bulk", textContent: t("Clear selection") });
    poolCol.append(el("div", { className: "reportit-bulkrow" }, [clearBtn]));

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
      typeDetails.querySelector("summary").textContent = filters.types.size ? `Types (${filters.types.size})` : t("Types · All");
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
    const titleInput = el("input", { className: "reportit-title-input", type: "text", placeholder: t("Report title (required)"), value: typeof mem.title === "string" ? mem.title : "" });
    const descInput = el("textarea", { className: "reportit-desc-input", placeholder: t("Short description (optional)"), rows: 2 });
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
    const flowMount = el("div", { className: "reportit-select-mount" });
    mountedControls.push(context.ui.mountSelect(flowMount, {
      value: pageFlow,
      options: [
        { value: "separate", label: t("Each note on a new page") },
        { value: "continuous", label: t("Continuous flow") },
      ],
      ariaLabel: t("Page flow"),
      onChange: (value) => { pageFlow = value; saveMemory(); },
    }));
    let footerAlignValue = mem.footerAlign === "left" ? "left" : "right";
    const footerAlignMount = el("div", { className: "reportit-select-mount" });
    mountedControls.push(context.ui.mountSelect(footerAlignMount, {
      value: footerAlignValue,
      options: [{ value: "left", label: t("Footer on the left") }, { value: "right", label: t("Footer on the right") }],
      ariaLabel: t("Footer alignment"),
      onChange: (value) => { footerAlignValue = value; saveMemory(); },
    }));
    const pageNumbers = el("input", { type: "checkbox", className: "nb-check", checked: mem.pageNumbers === true });
    pageNumbers.addEventListener("change", saveMemory);
    // Native file inputs render their button/status text in the OS UI language,
    // not the app's — hide it and drive the visible text ourselves so it stays
    // in the app's chosen language regardless of Windows locale.
    const logoInput = el("input", { className: "reportit-logo-input-native", type: "file", accept: "image/png,image/jpeg,image/webp,image/gif", hidden: true });
    const logoChoose = el("button", { type: "button", className: "reportit-bulk", textContent: t("Choose footer logo") });
    const logoStatus = el("span", { className: "reportit-logo-status", textContent: t("No logo chosen") });
    const logoPreview = el("img", { className: "reportit-logo-preview", alt: "", hidden: true });
    const logoClear = el("button", { type: "button", className: "reportit-bulk", textContent: t("Remove logo"), hidden: true });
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
    footerFields.append(footerNoteInput, el("div", { className: "reportit-logo-row" }, [logoInput, logoChoose, logoStatus, logoPreview, logoClear]),
      el("div", { className: "reportit-logo-row" }, [footerAlignMount, el("label", { className: "reportit-option" }, [pageNumbers, textNode(t("Number pages (including cover)"))]) ]));
    const coverFields = el("details", { className: "reportit-document-options" }, [el("summary", { textContent: t("Cover logos (optional)") })]);
    for (const [index, label] of [t("Company logo"), t("Client logo")].entries()) {
      const input = el("input", { type: "file", accept: "image/png,image/jpeg,image/webp,image/gif", hidden: true });
      const choose = el("button", { type: "button", className: "reportit-bulk", textContent: t("Choose {label}", { label }) });
      const thumbnail = el("img", { className: "reportit-logo-preview", alt: label });
      const remove = el("button", { type: "button", className: "reportit-bulk", textContent: t("Remove"), ariaLabel: t("Remove {label}", { label }) });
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
      coverFields.append(el("div", { className: "reportit-logo-row" }, [input, choose, thumbnail, remove]));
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
    pickCol.append(el("h3", { className: "reportit-col-head reportit-selection-head", textContent: t("Sections · drag to reorder") }), pickList, flowMount, propertiesDetails, coverFields, footerFields);
    const generateBtn = el("button", { type: "button", className: "reportit-generate", textContent: t("Generate report") });
    pickCol.append(generateBtn);
    const genNote = el("p", { className: "rp-note" });
    pickCol.append(genNote);

    titleInput.addEventListener("input", () => { updateGenerateEnabled(); saveMemory(); });
    function updateGenerateEnabled() {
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
        row.append(upBtn, downBtn, grip, el("span", { className: "reportit-pickrow-title", textContent: o.title }), el("span", { className: "reportit-pickrow-type", textContent: typeLabel(o.type) }), remove);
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
    const previewWrap = el("div", { className: "reportit-preview-wrap", hidden: true }, [
      el("div", { className: "reportit-preview-bar" }, [printBtn, editBtn]),
      el("p", { className: "rp-note reportit-preview-note" }),
      preview,
    ]);
    shell.append(previewWrap);

    const documents = documentPanel(context, pool);
    mountedControls.push(documents.settings);
    const quick = el("button", { type: "button", className: "reportit-chip", textContent: t("Quick report") });
    const mode = el("button", { type: "button", className: "reportit-chip", textContent: t("Document") });
    const tabs = el("div", { className: "reportit-bulkrow" }, [quick, mode]);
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
      if (active) { documents.showList(); documents.generate.before(coverFields); }
      else footerFields.before(coverFields);
    };
    quick.onclick = () => switchMode(false);
    mode.onclick = () => switchMode(true);
    switchMode(false);
    const exitPreview = () => {
      previewWrap.hidden = true;
      tabs.hidden = false;
      switchMode(documentMode);
      documents.generate.before(documents.diagnostics);
    };
    editBtn.addEventListener("click", exitPreview);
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
        documentResult = documents.build(fresh, coverLogos);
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
        return [{ title: o.title, type: showType.checked ? typeLabel(o.type) : "", blocks: normalizeHeadings(renderMarkdown(tiptapToMarkdown(o.content))), properties }];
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
        footer: { note: footerNoteInput.value, logoUri: footerLogoUri, align: footerAlignValue, pageNumbers: pageNumbers.checked },
        coverLogos,
      });
      const documentPages = await renderReport(model, result.uris, root);
      if (disposed) return;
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
      if (documentMode) preview.before(documents.diagnostics);
      tabs.hidden = documents.panel.hidden = builder.hidden = true;
      previewWrap.hidden = false;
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

.reportit-builder { display: grid; grid-template-columns: 1fr 1fr; gap: 28px; align-items: start; min-height: 0; }
@media (max-width: 900px) { .reportit-builder { grid-template-columns: 1fr; } }
.reportit-col { display: flex; flex-direction: column; gap: 8px; min-width: 0; }
.reportit-col-head { margin: 0 0 4px; font-size: 14px; font-weight: 600; color: var(--notible-text); }
.reportit-selection-head { margin-top: 12px; }
.reportit-select-all, .reportit-option { display: flex; align-items: center; gap: 8px; font-size: 12px; cursor: pointer; }
.reportit-select-all { padding: 10px 6px 6px; border-bottom: 1px solid var(--notible-border); }
.reportit-type-filter, .reportit-document-options { font-size: 12px; }
.reportit-type-filter summary, .reportit-document-options summary { cursor: pointer; padding: 8px 0; color: var(--notible-muted); }
.reportit-type-filter { flex-basis: 100%; }
.reportit-document-options { border-top: 1px solid var(--notible-border); margin-top: 8px; }
.reportit-document-options .reportit-logo-row { margin: 8px 0; }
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
.reportit-filters { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; }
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
.reportit-filters > .reportit-select-mount { flex: 1; }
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
.reportit-preview-bar { display: flex; gap: 10px; align-items: center; }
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
.rp-section-props dt { margin: 0; color: #888; }
.rp-section-props dt::after { content: ":"; }
.rp-section-props dd { margin: 0 0 0 4px; display: inline; color: #333; font-weight: 600; }
.rp-section-props dt, .rp-section-props dd { display: inline-block; }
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
.rp-hl { background: #fff2a8; padding: 0 2px; }
.rp-fields { table-layout: fixed; }
.rp-fields td:first-child { font-weight: 600; }
.rp-fields td > :last-child { margin-bottom: 0; }
.rp-table { width: 100%; border-collapse: collapse; margin: 0 0 12px; font-family: system-ui, -apple-system, "Segoe UI", sans-serif; font-size: 9.5pt; }
.rp-table th, .rp-table td { padding: 5px 8px; text-align: left; vertical-align: top; overflow-wrap: anywhere; border-bottom: 1px solid #e2e2e2; }
.rp-table th { font-weight: 600; border-bottom: 1.5px solid #999; }
.rp-img { display: block; max-width: 100%; max-height: 240mm; width: auto; height: auto; object-fit: contain; margin: 6px 0 12px; }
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
    version: "0.3.2",
    apiVersion: "1.30",
    description: "Turn chosen notes, tasks and issues into one tidy PDF report with a cover, contents and page numbers. Your notes stay as they are.",
    author: "Notible",
    permissions: ["data.read", "media.read", "workspace.ui"],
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
  const rich = value => normalizeHeadings(renderMarkdown(value));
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
      if (!row.optional) issue("field", node, path);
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
  const tree = documentTree(root, notes, true), resolve = documentIndex(notes);
  const fields = tree.source.fields, diagnostics = [...tree.diagnostics];
  const issue = (code, node, detail = "") => diagnostics.push({
    code, severity: code === "hidden" ? "info" : "warning", id: node?.note?.id ?? root.id, title: node?.title ?? root.title, detail, line: node?.line,
  });
  const profileName = options.profile ?? fields.profile;
  const profile = profileName && fields.profiles && Object.hasOwn(fields.profiles, profileName)
    ? fields.profiles[profileName] : null;
  let blocked = false;
  const stop = (...args) => { blocked = true; issue(...args); };
  if (tree.source.errors.length) stop("syntax", null, tree.source.errors.join(", "));
  if ((profileName || fields.profiles) && (!Array.isArray(profile?.allow) ||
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
    const label = source.fields.audience;
    if (!label && profile.unknown === "block") { stop("unlabelled", node); return false; }
    if (label && !profile.allow.includes(label)) { issue("excluded", node, exclusion(label)); return false; }
    return true;
  };
  const template = fields.template && resolve(String(fields.template));
  if (fields.template && template?.fields?.reportit !== "template") stop(template?.error || "template", null, fields.template);
  if (template?.errors?.length) stop("syntax", { note: template, title: template.title }, template.errors.join(", "));
  const layouts = template?.fields?.layouts ?? {};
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
      items.push(node);
      if (node.number) visit(node, node.number + ".", undefined, depth + 1);
      else visit(node, prefix, counter, depth + 1, inherited || !node.note);
    }
  }
  visit(tree);
  const first = new Map();
  items.forEach((node, i) => {
    if (node.note && !node.ref && !first.has(node.note.id)) first.set(node.note.id, i);
  });
  const sections = items.map(node => {
    const { note, title, number } = node;
    let blocks = [];
    if (node.ref) {
      const target = first.get(note?.id);
      if (target == null) issue("reference", node);
      else blocks = [{ kind: "reference", target, label: items[target].number || items[target].title }];
    } else if (note) {
      const kind = note.fields.kind ?? note.type;
      const layout = Object.hasOwn(layouts, kind) ? layouts[kind] : null;
      blocks = mappedBlocks(node, layout, issue);
      if (node.diagram || layout?.diagram === true) {
        const diagram = chainDiagram(node, resolve, allowed, profile, issue);
        if (diagram) blocks.push(diagram);
      }
    }
    return { title, number, depth: node.depth, blocks };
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
  const permitted = label => !profile || profile.allow.includes(label);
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
      if (label && !permitted(label)) {
        if (heading) skipHeading = heading[1].length;
        if (item) skipIndent = indent;
        report("excluded", lineNumber, label);
        continue;
      }
      let line = content;
      // Keep fenced labels nonempty so Mermaid can still draw the public diagram.
      if (profile) {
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

function documentPanel(context, pool) {
  const button = (textContent, className = "reportit-chip") => el("button", { type: "button", className, textContent });
  const heading = textContent => el("h3", { className: "reportit-col-head", textContent });
  const search = el("input", { type: "search", className: "reportit-search", placeholder: t("Search titles…"), ariaLabel: t("Document note") });
  const list = el("div", { className: "reportit-doc-list" });
  const profiles = el("div", { className: "reportit-bulkrow" });
  const selection = heading(t("Choose a document note to preview."));
  const status = el("p", { className: "rp-note", role: "status" });
  const generate = button(t("Preview document"), "reportit-generate");
  generate.disabled = true;
  const diagnostics = el("div", { className: "reportit-col reportit-diagnostics", hidden: true });
  const help = el("details", { className: "reportit-doc-help" }, [
    el("summary", { textContent: t("New document") }),
    el("p", { className: "rp-note", textContent: t("Create three notes with the titles below. Copy each example into its note. Settings go between the two --- lines. Pick links with [[. They keep working after a rename.") }),
  ]);
  for (const [title, textContent] of [
  [
    "Atlas",
    "---\nreportit: document\ntemplate: Grid\nprofiles: {\"guest\":{\"allow\":[\"public\"],\"unknown\":\"block\"}}\nprofile: guest\n---\n- Sky\n  - [[Cirrus]]\n  - [[Cirrus]] {ref}"
  ],
  [
    "Grid",
    "---\nreportit: template\nlayouts: {\"job\":{\"type\":\"keyValue\",\"rows\":[{\"label\":\"Cloud\",\"from\":\"body\"}]}}\n---"
  ],
  [
    "Cirrus",
    "---\nkind: job\naudience: public\n---\nIce crystals."
  ]
]) {
    help.append(heading(title), el("pre", { textContent }));
  }
  help.append(el("p", { className: "rp-note", textContent: t("Reopen ReportIt and preview Atlas for guest. Under Sky, the first Cirrus link prints a Cloud row using Grid. The second links back to it.") }));
  const settings = settingsEditor(context);
  const panel = el("div", { className: "reportit-builder", hidden: true }, [
    el("div", { className: "reportit-col" }, [heading(t("Document note")), search, list, help]),
    el("div", { className: "reportit-col" }, [selection, heading(t("Audience")), profiles, diagnostics, generate, status]),
    settings.root,
  ]);
  let selected, profile, documents;
  function showList() {
    documents ??= pool.filter(note => /reportit/i.test(note.content + note.props) && documentSource(note).fields.reportit === "document");
    list.replaceChildren();
    for (const note of documents) {
      if (!note.title.toLowerCase().includes(search.value.trim().toLowerCase())) continue;
      const choice = button(note.title);
      choice.title = String(note.id);
      choice.dataset.on = note.id === selected ? "yes" : "no";
      choice.onclick = () => {
        selected = note.id;
        selection.textContent = note.title;
        diagnostics.hidden = true;
        generate.disabled = false;
        const fields = documentSource(note).fields;
        profile = fields.profile;
        profiles.replaceChildren();
        const keys = Object.keys(fields.profiles ?? {});
        if (!keys.length) profiles.append(el("span", { className: "rp-note", textContent: t("All readers") }));
        for (const key of keys) {
          const chip = button(key);
          chip.dataset.on = profile === key ? "yes" : "no";
          chip.onclick = () => {
            profile = key;
            diagnostics.hidden = true;
            for (const other of profiles.children) other.dataset.on = other === chip ? "yes" : "no";
          };
          profiles.append(chip);
        }
        showList();
      };
      list.append(choice);
    }
    if (!list.childElementCount) list.append(el("p", { className: "rp-note", textContent: t("No document notes found") }));
  }
  search.oninput = showList;
  function build(notes, coverLogos) {
    const source = notes.find(n => n.id === selected);
    const result = source && documentSource(source).fields.reportit === "document"
      ? documentModel(source, notes, { profile, coverLogos })
      : { diagnostics: [{ code: "missing", title: selection.textContent }] };
    const messages = {
      missing: t("Missing note"), ambiguous: t("Ambiguous title"), syntax: t("Invalid syntax"),
      cycle: t("Document cycle"), depth: t("Maximum depth exceeded"), template: t("Invalid template"),
      layout: t("Invalid template"), path: t("Invalid field path"), field: t("Missing or invalid field"),
      reference: t("Missing full placement"), profile: t("Invalid profile"), unlabelled: t("Audience label required"),
      excluded: t("Excluded by profile"), hidden: t("Info · Hidden placement"), steps: t("Invalid steps"), job: t("Expected a job"),
    };
    diagnostics.replaceChildren(heading(t("Diagnostics")));
    diagnostics.hidden = !result.diagnostics.length;
    for (const entry of result.diagnostics) {
      const open = button([messages[entry.code], entry.title, entry.detail, entry.line].filter(Boolean).join(" · "), "reportit-bulk");
      open.dataset.severity = entry.severity ?? "warning";
      open.onclick = () => context.ui.openObject(entry.id ?? selected);
      diagnostics.append(open);
    }
    return result;
  }
  return { panel, generate, diagnostics, status, build, showList, settings };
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
