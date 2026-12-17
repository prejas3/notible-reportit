/**
 * Runnable check for ReportIt's pure functions — the markdown AST pipeline,
 * heading normalisation, media-reference collection, and the report model.
 * The DOM layer and the print flow need a DOM this check does not have, so
 * they are asserted against the source instead.
 *
 * node plugins/notible-reportit/self-check.mjs
 */
import { journal } from "../../scripts/cdp/scenarios/long-notes-fixture.cjs";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import plugin, {
  activatePreviewLink,
  buildTocModel,
  diagramSourcesIn,
  collectProperties,
  mediaRefsIn,
  mimeForExt,
  normalizeHeadings,
  parseInline,
  markdownFromModel,
  renderMarkdown,
  splitInlineImages,
  reportModel,
  tiptapToMarkdown,
  taskTableMarkdown,
  whiteboardToMarkdown,
  pluralText,
  SECTIONS,
} from "./main.js";

// I18N (Hive #28): UI strings are wrapped in t("…"); the source checks below
// look for the English literals, so read them without the wrapper.
const source = readFileSync(new URL("./main.js", import.meta.url), "utf8").replace(/\bt\((["'`])/g, "$1");

for (const paragraph of [
  { type: "paragraph", attrs: { notibleLayout: "literal" }, content: [{ type: "text", text: "**raw**" }] },
  { type: "paragraph", content: [{ type: "text", text: "\u200b\u200b\\*\\*raw\\*\\*" }] },
]) {
  const markdown = tiptapToMarkdown(JSON.stringify({ type: "doc", content: [paragraph] }));
  assert.doesNotMatch(markdown, /\u200b/u);
  const [block] = renderMarkdown(markdown);
  assert.ok(block.inline.every(({ kind }) => kind === "text"));
  assert.equal(block.inline.map(({ text }) => text).join(""), "**raw**");
}

// --- identity
const declared = JSON.parse(readFileSync(new URL("./plugin.json", import.meta.url), "utf8"));
assert.ok(plugin.manifest, "the entry module must export a manifest");
for (const field of ["id", "name", "version", "apiVersion", "description", "author"]) {
  assert.equal(plugin.manifest[field], declared[field], `${field} must match plugin.json`);
}
assert.equal(declared.apiVersion, "1.31", "document storage requires API 1.31");
assert.deepEqual([...declared.permissions].sort(), ["data.read", "media.read", "pluginData", "workspace.ui"]);
assert.equal(typeof plugin.onload, "function");
assert.equal(typeof plugin.onunload, "function");

// --- parseInline: safe links keep their destinations
assert.deepEqual(parseInline("plain"), [{ kind: "text", text: "plain" }]);
assert.deepEqual(parseInline("see [the docs](https://x)"), [{ kind: "text", text: "see " }, { kind: "link", text: "the docs", href: "https://x" }]);
assert.deepEqual(parseInline("([Guide [v2]](https://example.org/a_(b)?q=1))"), [
  { kind: "text", text: "(" },
  { kind: "link", text: "Guide [v2]", href: "https://example.org/a_(b)?q=1" },
  { kind: "text", text: ")" },
]);
assert.deepEqual(parseInline("(http://example.org/a_(b)), mailto:hello@example.org."), [
  { kind: "text", text: "(" },
  { kind: "link", text: "http://example.org/a_(b)", href: "http://example.org/a_(b)" },
  { kind: "text", text: "), " },
  { kind: "link", text: "mailto:hello@example.org", href: "mailto:hello@example.org" },
  { kind: "text", text: "." },
]);
assert.deepEqual(parseInline("[unsafe](javascript:alert(1))"), [{ kind: "text", text: "unsafe" }]);
assert.deepEqual(parseInline("[file](file:///local.txt)"), [{ kind: "text", text: "file" }]);
assert.deepEqual(parseInline("ftp://proxy/https://example.org"), [{ kind: "text", text: "ftp://proxy/https://example.org" }]);
const openedUrls = [];
const scrolledTo = [];
const linkNotices = [];
const previewUi = {
  openExternalUrl: async (url) => { openedUrls.push(url); },
  notice: (message) => { linkNotices.push(message); },
};
async function clickPreviewLink(href, cssClass, ui = previewUi) {
  const link = { getAttribute: () => href, classList: { contains: (name) => name === cssClass } };
  const preview = {
    contains: (element) => element === link,
    querySelector: (selector) => ({ scrollIntoView: () => { scrolledTo.push(selector); } }),
  };
  let prevented = false;
  await activatePreviewLink({
    type: "click",
    target: { closest: () => link },
    preventDefault: () => { prevented = true; },
  }, preview, ui);
  assert.ok(prevented, "a preview anchor never uses browser navigation");
}
await clickPreviewLink("https://example.org/wiki/Test_(example)?a=1&b=2", "rp-link");
await clickPreviewLink("mailto:hello@example.org", "rp-link");
await clickPreviewLink("javascript:alert(1)", "rp-link");
await clickPreviewLink("file:///local.txt", "rp-link");
await clickPreviewLink("https://example.org/unrecognized-anchor", "");
await clickPreviewLink("#rp-section-2", "rp-toc-entry");
assert.deepEqual(openedUrls, ["https://example.org/wiki/Test_(example)?a=1&b=2", "mailto:hello@example.org"]);
assert.deepEqual(scrolledTo, ["#rp-section-2"]);
await clickPreviewLink("https://example.org", "rp-link", {
  ...previewUi,
  openExternalUrl: async () => { throw new Error("No default browser"); },
});
assert.deepEqual(linkNotices, ["Could not open the link."]);
assert.deepEqual(parseInline('a [t](u "title") b'), [{ kind: "text", text: "a " }, { kind: "text", text: "t" }, { kind: "text", text: " b" }]);
assert.deepEqual(parseInline("a [[Design Notes]] b"), [{ kind: "text", text: "a " }, { kind: "text", text: "Design Notes" }, { kind: "text", text: " b" }]);
assert.deepEqual(parseInline("mid ![alt](media/x.png) line"), [{ kind: "text", text: "mid " }, { kind: "text", text: "alt" }, { kind: "text", text: " line" }], "a mid-line image reduces to its alt text");
assert.deepEqual(parseInline("**bold** and *em* and `code` and ==hl=="), [
  { kind: "strong", text: "bold" }, { kind: "text", text: " and " },
  { kind: "em", text: "em" }, { kind: "text", text: " and " },
  { kind: "code", text: "code" }, { kind: "text", text: " and " },
  { kind: "hl", text: "hl" },
]);
assert.deepEqual(parseInline("`*not italic*`"), [{ kind: "code", text: "*not italic*" }], "no emphasis parse inside code");
// underscores inside a word are literal (job names like SET_LD_TO_PLANNED)
assert.deepEqual(parseInline("job SET_LD_TO_PLANNED ran"), [{ kind: "text", text: "job SET_LD_TO_PLANNED ran" }], "intraword underscores are not emphasis");
assert.deepEqual(parseInline("an _emphasised_ word"), [{ kind: "text", text: "an " }, { kind: "em", text: "emphasised" }, { kind: "text", text: " word" }], "word-flanked underscore emphasis still parses");

// --- renderMarkdown: one case per block kind
const heading = renderMarkdown("# Title")[0];
assert.deepEqual(heading, { kind: "heading", level: 1, inline: [{ kind: "text", text: "Title" }] });
assert.equal(renderMarkdown("###### deep")[0].level, 6);

const adjacent = ["**Survey**", "", "North", "South", "West", "East", "Centre"];
const stored = JSON.stringify({ type: "doc", content: adjacent.map(text => ({ type: "paragraph", content: text ? [{ type: "text", text }] : [] })) });
const six = renderMarkdown(tiptapToMarkdown(stored), true);
assert.deepEqual(six.map(block => block.kind), Array(6).fill("para"));
const exportedBody = blocks => markdownFromModel({ parts: ["body"], sections: [{ title: "Map", blocks }] }).markdown;
assert.ok(exportedBody(six).endsWith(adjacent.filter(Boolean).join("\n\n") + "\n"));
for (const marker of ["  ", "\\"]) {
  const hard = renderMarkdown("North" + marker + "\nSouth", true);
  assert.equal(hard[0].inline[1].kind, "break");
  assert.ok(exportedBody(hard).endsWith("North  \nSouth\n"));
}

assert.deepEqual(renderMarkdown("just a paragraph")[0], { kind: "para", inline: [{ kind: "text", text: "just a paragraph" }] });
assert.equal(renderMarkdown("line one\nline two")[0].inline.map((s) => s.text).join(""), "line one line two", "soft-wrapped lines join into one paragraph");

const list = renderMarkdown("- one\n- two")[0];
assert.equal(list.kind, "list");
assert.equal(list.ordered, false);
assert.equal(list.items.length, 2);
assert.equal(renderMarkdown("1. a\n2. b")[0].ordered, true);

const tasks = renderMarkdown("- [ ] open\n- [x] done\n- plain")[0];
assert.equal(tasks.items[0].checked, false);
assert.equal(tasks.items[1].checked, true);
assert.equal(tasks.items[2].checked, null, "a non-task item carries checked: null");

const code = renderMarkdown("```\nconst x = *1*;\n# not a heading\n```")[0];
assert.deepEqual(code, { kind: "code", text: "const x = *1*;\n# not a heading" }, "fenced content is verbatim, no inline or block parsing");

const quote = renderMarkdown("> a quote\n> over two lines")[0];
assert.equal(quote.kind, "quote");
assert.equal(quote.blocks[0].kind, "para");

assert.deepEqual(renderMarkdown("---")[0], { kind: "hr" });
assert.deepEqual(renderMarkdown("***")[0], { kind: "hr" });

const image = renderMarkdown("![a screenshot](media/11111111-2222-3333-4444-555555555555.png)")[0];
assert.deepEqual(image, { kind: "image", src: "media/11111111-2222-3333-4444-555555555555.png", alt: "a screenshot" });

// Notible stores images with no blank line around them — a paragraph must not
// swallow the next line when it is entirely an image.
const packed = renderMarkdown("some text\n![shot](media/11111111-1111-1111-1111-111111111111.png)\nmore text");
assert.deepEqual(packed.map((b) => b.kind), ["para", "image", "para"], "a tightly-packed image is still its own block");

// raw HTML in content is not markup — it becomes paragraph text
const rawHtml = renderMarkdown('<img src="media/11111111-2222-3333-4444-555555555555.png">')[0];
assert.equal(rawHtml.kind, "para");
assert.ok(rawHtml.inline.some((s) => s.text.includes("<img")), "a raw <img> line survives as literal text, not an image block");

// untrusted / malformed input must not throw
assert.deepEqual(renderMarkdown(null), []);
assert.deepEqual(renderMarkdown(""), []);
assert.doesNotThrow(() => renderMarkdown("#### \n\n> \n\n- \n\n```\nunclosed"));

// --- tiptapToMarkdown: a legacy Tiptap doc flattens; plain markdown passes through
assert.equal(tiptapToMarkdown("## already markdown\n\ntext"), "## already markdown\n\ntext", "a non-JSON string is returned unchanged");
assert.equal(tiptapToMarkdown("{not json"), "{not json", "an unparseable string is returned unchanged");
assert.equal(tiptapToMarkdown('{"type":"other"}'), '{"type":"other"}', "JSON that is not a doc is returned unchanged");
const legacy = JSON.stringify({
  type: "doc",
  content: [
    { type: "heading", attrs: { level: 2 }, content: [{ type: "text", text: "Case description" }] },
    { type: "paragraph", content: [{ type: "text", text: "plain " }, { type: "text", text: "bold", marks: [{ type: "bold" }] }, { type: "text", text: " end" }] },
    { type: "codeBlock", attrs: { language: "sql" }, content: [{ type: "text", text: "SELECT 1;" }] },
    { type: "image", attrs: { src: "media/11111111-1111-1111-1111-111111111111.png", alt: "shot" } },
    { type: "bulletList", content: [{ type: "listItem", content: [{ type: "paragraph", content: [{ type: "text", text: "one" }] }] }] },
    { type: "taskList", content: [{ type: "taskItem", attrs: { checked: true }, content: [{ type: "paragraph", content: [{ type: "text", text: "done" }] }] }] },
  ],
});
const asMd = tiptapToMarkdown(legacy);
assert.ok(asMd.includes("## Case description"));
assert.ok(asMd.includes("plain **bold** end"), "inline marks survive the conversion");
assert.ok(asMd.includes("```sql\nSELECT 1;\n```"));
assert.ok(asMd.includes("![shot](media/11111111-1111-1111-1111-111111111111.png)"));
assert.ok(asMd.includes("- one"));
assert.ok(asMd.includes("- [x] done"));
// and the converted markdown feeds the normal parser to a real AST
const legacyBlocks = renderMarkdown(tiptapToMarkdown(legacy));
assert.deepEqual(legacyBlocks.map((b) => b.kind), ["heading", "para", "code", "image", "list"]);
assert.equal(legacyBlocks[0].level, 2);
const legacyList = legacyBlocks[4];
assert.equal(legacyList.items[0].checked, null, "the bullet item stays a plain item");
assert.equal(legacyList.items[1].checked, true, "the task item keeps its ticked state");

// --- normalizeHeadings: one pass, no double-map
const norm = normalizeHeadings([
  { kind: "heading", level: 1, inline: [] },
  { kind: "heading", level: 2, inline: [] },
  { kind: "heading", level: 3, inline: [] },   // the case a sequential map breaks
  { kind: "heading", level: 5, inline: [] },
  { kind: "heading", level: 6, inline: [] },
  { kind: "para", inline: [] },
], 2);
assert.deepEqual(norm.map((b) => b.level ?? "para"), [3, 4, 5, 6, 6, "para"]);
const normQuote = normalizeHeadings([{ kind: "quote", blocks: [{ kind: "heading", level: 1, inline: [] }] }], 2);
assert.equal(normQuote[0].blocks[0].level, 3, "headings inside a blockquote are normalised too");

// --- mediaRefsIn
const refBlocks = renderMarkdown([
  "![one](media/11111111-1111-1111-1111-111111111111.png)",
  "",
  "![again](media/11111111-1111-1111-1111-111111111111.png)",
  "",
  "![vector](media/22222222-2222-2222-2222-222222222222.svg)",
  "",
  "![notuuid](media/not-a-uuid.png)",
  "",
  "![remote](https://host/media/33333333-3333-3333-3333-333333333333.png)",
].join("\n"));
assert.deepEqual(mediaRefsIn(refBlocks), ["media/11111111-1111-1111-1111-111111111111.png"], "only embeddable media refs, deduped; svg, non-uuid and remote excluded");
assert.deepEqual(mediaRefsIn([]), []);

// --- mimeForExt
assert.equal(mimeForExt("media/x.png"), "image/png");
assert.equal(mimeForExt("y.JPG"), "image/jpeg");
assert.equal(mimeForExt("z.webp"), "image/webp");
assert.throws(() => mimeForExt("a.svg"), /no MIME type/, "SVG is refused");
assert.throws(() => mimeForExt("a.txt"), /no MIME type/);

// --- buildTocModel / reportModel
assert.deepEqual(buildTocModel(["A", "B", "C"]), ["A", "B", "C"]);
const model = reportModel({
  title: "  Q3 Review  ",
  description: "",
  dateText: "1 September 2026",
  sections: [
    { title: "First", type: "note", blocks: [{ kind: "para", inline: [] }] },
    { title: "", type: "issue", blocks: [] },
  ],
});
assert.equal(model.cover.title, "Q3 Review");
assert.equal(model.cover.description, "");
assert.deepEqual(model.toc, ["First", "Untitled"]);
assert.equal(model.sections.length, 2);
assert.equal(model.sections[1].title, "Untitled");
assert.equal(reportModel({}).cover.title, "Report", "an empty title falls back");

// --- optional page footer
assert.deepEqual(reportModel({}).footer, { note: "", logoUri: "", align: "right", pageNumbers: false }, "no footer by default");
const footed = reportModel({ footer: { note: "  Confidential  ", logoUri: "data:image/png;base64,AAAA" } });
assert.deepEqual(footed.footer, { note: "Confidential", logoUri: "data:image/png;base64,AAAA", align: "right", pageNumbers: false });
assert.equal(reportModel({ footer: { align: "left", pageNumbers: true } }).footer.pageNumbers, true);
assert.equal(reportModel({ footer: { align: "left" } }).footer.align, "left");
assert.equal(reportModel({ footer: { align: "invalid" } }).footer.align, "right");
assert.deepEqual(reportModel({ coverLogos: ["https://remote/logo.png", "data:image/svg+xml;base64,AAAA"] }).cover.logos, []);
assert.equal(reportModel({ coverLogos: Array(3).fill("data:image/png;base64,AAAA") }).cover.logos.length, 2);
assert.equal(reportModel({ footer: { logoUri: "https://evil/logo.png" } }).footer.logoUri, "", "a non-data: logo URL is rejected");
assert.equal(reportModel({ footer: { note: 5 } }).footer.note, "5");

// --- the DOM layer and print flow, asserted against the source
for (const banned of ["innerHTML", "outerHTML", "insertAdjacentHTML", "document.write"]) {
  assert.ok(!source.includes(banned), `${banned} must not appear: titles and bodies are untrusted text`);
}
assert.ok(source.includes("createElement") && source.includes("textContent"), "the DOM is built from elements, not markup strings");
assert.ok(source.includes("context.views.register({") && /views\.register\(\{[\s\S]{0,160}mount:/.test(source), "the surface is a registered view with a mount");
assert.ok(/navIcon: "bar-chart"/.test(source), "the nav card uses the bar-chart icon");
assert.ok(source.includes("context.data.media.read"), "images come through the 1.14 media API");
assert.ok(source.includes("@page") && source.includes("break-after: page"), "the print stylesheet sets A4 and page breaks");
assert.ok(/@page\s*\{[^}]*margin:\s*0/.test(source), "the print page has margin:0 so Chromium adds no URL/date/page-number chrome");
assert.ok(source.includes("rp-footer") && source.includes("position: absolute") && source.includes("FileReader"), "each sheet owns its footer and locally-read logo");
assert.ok(source.includes("window.print") && source.includes("afterprint"), "printing is window.print with an afterprint restore");
assert.ok(source.includes('el("div", { id: "rp-print-host" })') || source.includes('id: "rp-print-host"'), "the document is reparented to a top-level host for printing");
assert.ok(source.includes("IMAGE_BUDGET_BYTES") && source.includes("IMAGE_CONCURRENCY"), "image reads are bounded by a byte budget and a concurrency cap");
assert.ok(source.includes("limit: 5000") && source.includes("pool.length === 5000"), "the 5000-row query cap is surfaced, not swallowed");
assert.ok(source.includes('addEventListener("pointerdown"') && source.includes('addEventListener("pointermove", move)') && !source.includes('draggable'), "reorder is pointer-drag (HTML5 DnD is dead in the Tauri webview)");
assert.ok(source.includes("reportit-move") && source.includes("movePick("), "the pick list also has explicit up/down buttons, not drag only");
assert.ok(!source.includes("context.storage") && !source.includes("objects.update("), "no source note edits or local-only document storage");
assert.ok(/let builderMemory = null;/.test(source) && source.includes("saveMemory()"), "the builder restores this session's last title/filters/selection from an in-memory var");

// --- collectProperties: schema fields + per-note ad-hoc _customFields
const typesByName = new Map([
  ["issue", { name: "issue", schema: JSON.stringify({ fields: { severity: { type: "select", options: ["low", "high"] } } }) }],
]);
const propPool = [
  { id: "1", type: "issue", props: JSON.stringify({ severity: "high", _customFields: [{ key: "custom_sf", label: "SF case number", type: "text" }], custom_sf: "SF-100" }) },
  { id: "2", type: "issue", props: JSON.stringify({ _customFields: [{ key: "custom_jira", label: "JIRA case number", type: "text" }], custom_jira: "JIRA-9" }) }, // no severity set
  { id: "3", type: "note", props: "{}" }, // nothing at all
];
const { catalog, valuesById } = collectProperties(propPool, typesByName);
assert.deepEqual(catalog.sort((a, b) => a.key.localeCompare(b.key)), [
  { key: "custom_jira", label: "JIRA case number" },
  { key: "custom_sf", label: "SF case number" },
  { key: "severity", label: "Severity" },
], "the catalog is the union of schema fields and ad-hoc custom fields across the pool, deduplicated by key");
assert.deepEqual(valuesById.get("1"), { severity: "high", custom_sf: "SF-100" }, "a note's own values only, empty/unset keys absent");
assert.deepEqual(valuesById.get("2"), { custom_jira: "JIRA-9" }, "severity is unset on this note and is not reported as a value");
assert.ok(!valuesById.has("3"), "a note with no property values at all is absent, not an empty object");

// --- reportModel: section properties render only what's present, blank ones dropped
const withProps = reportModel({
  sections: [
    { title: "Case A", properties: [{ label: "SF case number", value: "SF-100" }, { label: "JIRA case number", value: "  " }] },
    { title: "Case B" }, // no properties key at all
  ],
});
assert.deepEqual(withProps.sections[0].properties, [{ label: "SF case number", value: "SF-100" }], "a blank value is dropped, not printed as an empty line");
assert.deepEqual(withProps.sections[1].properties, [], "a section with no properties input normalises to an empty list");

// --- builder filters
assert.ok(source.includes("filters.tag") && source.includes('"Any tag"') && source.includes("o.tags.includes(filters.tag)"), "the pool can be filtered by a props tag");
assert.ok(source.includes("const matchesFilters =") && source.includes("selectAll.indeterminate") && source.includes('textContent: "Clear selection"'), "tri-state selection of filtered objects, and clear");
assert.ok(source.includes("readTags(o.props)"), "pool rows carry their tags, read from props");

// --- themed dropdowns: container/tag/footer-alignment use the host Select,
// not a native <select> (which looks like a bare browser control, not the
// app's own nb-select dropdowns)
assert.ok(!/el\("select"/.test(source), "no native <select> is built by hand anymore");
assert.ok((source.slice(0, source.indexOf("function settingsEditor(")).match(/context\.ui\.mountSelect\(/g) || []).length === 4, "container, tag, footer alignment and reader profile each mount the themed Select");
assert.ok(source.includes("for (const control of mountedControls) control.dispose()"), "mounted Select controls are disposed with the surface");

// --- drag auto-scroll: dragging toward the pick list's edge scrolls it,
// rather than letting the dragged row run into the overflow clip and vanish
assert.ok(source.includes("autoScrollTick") && source.includes("cancelAnimationFrame(autoScrollFrame)"), "drag has an edge-triggered auto-scroll loop, cancelled on drop");
assert.ok(source.includes("scrollAdjust"), "the dragged row's position compensates for auto-scroll, not just the raw pointer delta");

// --- table of contents links to its section
assert.ok(source.includes('el("a", { className: "rp-toc-entry", href: `#rp-section-${index}` }') , "each contents row is an in-document link to its section");
assert.ok(source.includes('id: `rp-section-${index}`'), "each section heading carries the matching anchor id");

// --- properties picker is scoped to the current selection, and note type is optional
assert.ok(source.includes("propertyCatalog.filter((p) => selectedIds.some((id) => propertyValuesById.get(id)?.[p.key] !== undefined))"), "the properties picker only offers keys present on a currently selected note");
assert.ok(source.includes("showType.checked ? typeLabel(o.type) : \"\""), "the note-type line is optional, off hides it entirely rather than printing a blank");

// --- a screenshot at the END of a text line (or of a numbered step) must still reach the report.
// This is the shape of a real note: a legacy Tiptap document whose step text ends in "![](media/…)".
{
  const ref = (n) => `media/${n}0000000-0000-4000-8000-000000000000.png`;
  const doc = JSON.stringify({ type: "doc", content: [
    { type: "paragraph", content: [{ type: "text", text: "3. We'll perform the steps" + "![](" + ref(1) + ")" }] },
    { type: "paragraph", content: [{ type: "text", text: "4. About 11:12 a timeout" + "![](" + ref(2) + ")" }] },
    { type: "paragraph", content: [{ type: "text", text: "plain ![](" + ref(3) + ") tail text" }] },
  ] });
  const blocks = renderMarkdown(tiptapToMarkdown(doc));
  assert.deepEqual(mediaRefsIn(blocks), [ref(1), ref(2), ref(3)], "every mid-line screenshot is collected for loading");
  assert.equal(blocks.filter((b) => b.kind === "image").length, 3, "each becomes its own image block");
  const second = blocks.find((b) => b.kind === "list" && b.start === 4);
  assert.ok(second, "a list split by a screenshot keeps its own number (4.), not restart at 1");
  const tail = blocks[blocks.length - 1];
  assert.equal(tail.kind, "para", "text after an inline image is kept as its own paragraph");
  assert.equal(tail.inline.map((x) => x.text).join(""), "tail text");
  // every list dialect and placement keeps its screenshots
  const shot = (n) => "![](" + ref(n) + ")";
  const shapes = [
    ["- one " + shot(1) + "\n- two " + shot(2), 2],
    ["* a " + shot(1) + "\n+ b " + shot(2), 2],
    ["- [ ] a " + shot(1) + "\n- [x] b " + shot(2), 2],
    ["- a\n" + shot(1) + "\n- b", 1],
    ["1. a\n   " + shot(1) + "\n2. b", 1],
    ["- a\n  " + shot(1) + "\n- b", 1],
    ["- a\n  - b " + shot(1) + "\n  - c " + shot(2), 2],
    ["- x " + shot(1) + " y " + shot(2) + " z", 2],
    ["## Title " + shot(1), 1],
    ["> quoted " + shot(1) + "\n> more " + shot(2), 2],
  ];
  for (const [md, want] of shapes) assert.equal(mediaRefsIn(renderMarkdown(md)).length, want, "screenshots kept in: " + JSON.stringify(md));
  // code fences and quotes are not rewritten
  assert.deepEqual(splitInlineImages(["```", "x ![](" + ref(1) + ") y", "```"]), ["```", "x ![](" + ref(1) + ") y", "```"]);
  assert.deepEqual(splitInlineImages(["> a ![](" + ref(1) + ")"]), ["> a ![](" + ref(1) + ")"]);
  // external images are untouched (never fetched anyway)
  assert.deepEqual(splitInlineImages(["a ![](https://x/y.png) b"]), ["a ![](https://x/y.png) b"]);
}

// I18N (Hive #55): one table by count. English: one / other. Polish: one / few / other.
// A locale without the translation, or an old Core whose t returns the key, must show English.
{
  const strings = JSON.parse(readFileSync(new URL("./locales/pl.json", import.meta.url), "utf8")).strings;
  const translate = (language) => (key, values) => {
    const text = language === "pl" && strings[key] !== undefined ? strings[key] : key;
    return values ? text.replace(/\{(\w+)\}/g, (whole, name) => (name in values ? String(values[name]) : whole)) : text;
  };
  const show = (text, count) => text.replace("{count}", String(count));
  for (const count of [1, 2, 5, 22]) {
    assert.equal(pluralText(translate("en"), SECTIONS, count, "en", { count }), show(count === 1 ? "{count} section" : "{count} sections", count), `English for ${count}`);
    assert.equal(pluralText(translate("pl"), SECTIONS, count, "pl", { count }), show(count === 1 ? "{count} sekcja" : count === 5 ? "{count} sekcji" : "{count} sekcje", count), `Polish for ${count}`);
  }
  assert.equal(pluralText(translate("cs"), SECTIONS, 2, "cs", { count: 2 }), show("{count} sections", 2), "a locale with no translation shows English");
  assert.equal(pluralText(translate("en"), SECTIONS, 2, "pl", { count: 2 }), show("{count} sections", 2), "an old Core (t returns the key) shows English");
}

console.log("Notible ReportIt self-check passed.");

// --- GFM tables (legacy Tiptap notes store each row as its own paragraph)
{
  const md = tiptapToMarkdown(JSON.stringify({ type: "doc", content: [
    "Intro text.", "| load_id | pick_stop_id | drop |", "| --- | ---: | :---: |", "| 959190 | 1681839 | **x** |", "| 959321 | a \\| b |",
  ].map((text) => ({ type: "paragraph", content: [{ type: "text", text }] })) }));
  const blocks = renderMarkdown(md);
  assert.deepEqual(blocks.map((b) => b.kind), ["para", "table"], "a table right under a paragraph is its own block");
  const table = blocks[1];
  assert.deepEqual(table.align, ["left", "right", "center"]);
  assert.deepEqual(table.head.map((c) => c[0].text), ["load_id", "pick_stop_id", "drop"]);
  assert.equal(table.rows.length, 2);
  assert.deepEqual(table.rows[0][2], [{ kind: "strong", text: "x" }]);
  assert.deepEqual(table.rows[1].map((c) => c[0].text), ["959321", "a | b", ""], "escaped pipe stays in the cell; short rows pad");
  assert.deepEqual(renderMarkdown("a\n---\nb").map((b) => b.kind), ["para", "hr", "para"], "a bare --- is still a rule, not a table");
}
console.log("tables ok");

// --- Mermaid blocks keep their language; their sources are collected for drawing (API 1.20)
{
  const blocks = renderMarkdown(["```mermaid", "flowchart LR", "  A --> B", "```", "", "```js", "x()", "```", "", "> ```mermaid", "> pie", "> ```"].join(String.fromCharCode(10)));
  assert.deepEqual(blocks.map((b) => b.lang ?? null), ["mermaid", "js", null]);
  assert.deepEqual(diagramSourcesIn(blocks), ["flowchart LR" + String.fromCharCode(10) + "  A --> B", "pie"]);
  assert.match(source, /renderCodeBlockSvg/, "report must draw diagrams through context.editor.renderCodeBlockSvg");
  assert.match(source, /typeof draw !== "function"\) return;/, "an older Core without the API must fall back to the source");
}
assert.match(source, /uris\.set\(DIAGRAM_KEY \+ source, asXml\(svg\)\)/, "Mermaid SVG must be rewritten as XML: an <img> refuses its unclosed <br> (0.1.14 printed a broken picture)");
console.log("diagrams ok");


// --- 0.1.16 (P2): a whiteboard reads as an outline, not raw JSON; tasks can be one table.
{
  const board = { version: 1, nodes: [
    { id: "s", kind: "section", text: "Ideas", x: 0, y: 0, width: 500, height: 300 },
    { id: "a", kind: "card", text: "Pack boxes", x: 10, y: 10, width: 100, height: 50 },
    { id: "t", kind: "table", rows: [["Room", "Boxes"], ["Kitchen", "12"]], x: 10, y: 100, width: 200, height: 80 },
    { id: "b", kind: "card", text: "Book the van", x: 600, y: 10, width: 100, height: 50 },
  ], edges: [{ id: "e", from: "a", to: "b" }], viewport: { x: 0, y: 0, zoom: 1 } };
  const md = tiptapToMarkdown(JSON.stringify(board));
  assert.ok(!md.includes('"nodes"'), "no raw JSON");
  assert.match(md, /### Ideas/);
  assert.ok(md.indexOf("Pack boxes") < md.indexOf("Book the van"), "cards in a section come first");
  assert.match(md, /\| Kitchen \| 12 \|/, "a table stays a table");
  assert.match(md, /Pack boxes → Book the van/, "arrows are listed");
  assert.equal(whiteboardToMarkdown({ version: 1, nodes: [], edges: [] }), "This whiteboard is empty.");
  const table = taskTableMarkdown([{ id: "1", title: "Write | brief" }], new Map([["1", { status: "in-progress", priority: "high", due: "2026-10-05T09:00" }]]));
  assert.match(table, /\| Write \/ brief \| In progress \| High \| 2026-10-05 \|/);
  assert.equal(renderMarkdown(table).filter((block) => block.kind === "table").length, 1, "renders as one table");
  assert.ok(source.includes('["status", "priority", "due"]'), "status, priority and due are on by default");
}
console.log("0.1.16 ok");

import { documentTree } from "./main.js";
const docNote = (body, fields = "") => ({ id: "root", title: "Atlas", content: "---\nreportit: document\n" + fields + "---\n" + body });
const seed = { id: "a", title: "Renamed", content: "Clouds" };
const outline = docNote('- Sky\n  - [[id:a]]\n  - [[id:a]] {title: "Blue, pale"}\n  - [[id:a]] {ref}\n- [[Lost]]\n- [[Renamed]]\n- [[id:root]]');
const tree = JSON.parse(JSON.stringify(documentTree(outline, [outline, seed, { ...seed, id: "b" }])));
assert.deepEqual(tree.children.map(n => n.diagnostics), [[], ["missing"], ["ambiguous"], ["cycle"]]);
const repeats = tree.children[0].children;
assert.deepEqual(repeats.map(n => n.title), ["Renamed", "Blue, pale", "Renamed"]);
assert.equal(new Set(repeats.map(n => n.id)).size, 3);
assert.ok(repeats.every(n => n.note.id === "a") && repeats[2].ref);
assert.equal(documentTree(docNote(Array.from({ length: 13 }, (_, i) => " ".repeat(i) + "- Level").join("\n")), []).diagnostics[0].code, "depth");

import { documentSections } from "./main.js";
const layouts = {
  job: { type: "keyValue", width: 20, rows: [
    { label: "Name", from: "title" }, { label: "Sky", from: "section.Sky" },
    { label: "Code", from: "props.code", optional: true },
  ] },
  chain: { type: "keyValue", width: 16, rows: [{ label: "Steps", from: "body" }] },
};
const templateNote = data => ({ id: "tpl", title: "Cards", content: "---\nreportit: template\nlayouts: " + JSON.stringify(data) + "\n---" });
const job = { ...seed, content: "---\nkind: job\n---\n## Sky\n- Cool\n- Warm\n\n## Sea\nBlue" };
const chain = { id: "c", title: "Day", content: "---\nkind: chain\n---\nMorning" };
const mapped = docNote("- [[id:a]]\n- [[id:c]]\n- [[id:a]]\n- [[id:a]] {ref}", "template: Cards\n");
const buildCards = (data, item = job) => documentSections(mapped, [templateNote(data), item, chain]);
const cards = buildCards(layouts);
assert.deepEqual(cards.diagnostics, []);
assert.deepEqual(cards.sections.map(s => s.blocks[0].width), [20, 16, 20, undefined]);
assert.equal(cards.sections[0].blocks[0].rows.length, 2);
assert.equal(cards.sections[0].blocks[0].rows[1].blocks[0].kind, "list");
assert.equal(cards.sections[3].blocks[0].target, 0);
assert.equal(buildCards(layouts, { ...job, props: '{"code":"A"}' }).sections[0].blocks[0].rows.length, 3);
assert.deepEqual(buildCards({ job: { type: "keyValue", rows: [{ label: "X", from: "bad.path" }, { label: "Y", from: "props.absent" }] } }).diagnostics.slice(0, 2).map(d => d.code), ["path", "field"]);
assert.equal(documentSections(docNote("- [[id:a]] {ref}"), [job]).diagnostics[0].code, "reference");

import { documentModel } from "./main.js";
const historyRows = Array.from({ length: 20 }, (_, i) => ({ version: i, comment: "Edit" }));
const numbered = documentModel(docNote("- Intro {unnumbered}\n- Sky\n  - [[id:a]]\n  - Skip {hidden}\n  - [[id:a]]", "history: " + JSON.stringify(historyRows) + "\n"), [seed]).model;
assert.deepEqual(numbered.toc, ["Change history", "Intro", "1 Sky", "1.1 Renamed", "1.2 Renamed"]);
assert.deepEqual(numbered.toc.slice(1), numbered.sections.map(s => s.title));
assert.equal(numbered.history.blocks[0].rows.length, 20);

const profiles = { guest: { allow: ["public"], unknown: "block" }, staff: { allow: ["public", "internal"] } };
const audienceDoc = docNote("- [[id:a]]\n- [[id:b]]\n  - [[Lost]]\n- [[id:c]]\n- [[id:b]] {ref}", "profiles: " + JSON.stringify(profiles) + "\nprofile: guest\n");
const restricted = { id: "b", title: "Secret", content: "---\naudience: internal\n---\nSecret" };
const published = { ...seed, content: "---\naudience: public\n---\n[Secret](id:b)\n![Secret](media/example.png) {audience: internal}\n## Secret {audience: internal}\n[[Lost]]\n### Secret\n## Visible\nSafe" };
const sharedChain = { ...chain, props: { audience: "public" } };
const sources = [published, restricted, sharedChain];
const guest = documentModel(audienceDoc, sources);
assert.deepEqual(guest.model.toc, ["1 Renamed", "2 Day"]);
assert.doesNotMatch(JSON.stringify(guest.model), /Secret|example.png/);
assert.ok(guest.diagnostics.some(d => d.code === "excluded") && !guest.diagnostics.some(d => d.code === "missing"));
assert.match(JSON.stringify(documentModel(audienceDoc, sources, { profile: "staff" }).model), /Secret/);
assert.equal(documentModel(audienceDoc, [seed, restricted, chain]).model, null);
assert.equal(documentModel(audienceDoc, sources, { profile: "typo" }).blocked, true);
assert.ok(documentModel(docNote("- [[id:a]] {hidden}\n- [[id:a]] {ref}"), [seed]).diagnostics.some(d => d.code === "reference"));

const flowJobs = ["Start", 'Rain"] --> X', "Secret", "Finish"].map((title, i) => ({
  id: String(i), title, props: { kind: "job", audience: i === 2 ? "internal" : "public" },
}));
const route = { ...sharedChain, props: { audience: "public", steps: ["id:0", ["id:1", "id:2"], "id:3"] } };
const charts = documentModel(docNote("- [[id:c]] {diagram}\n- [[id:d]] {diagram}", "profiles: " + JSON.stringify(profiles) + "\nprofile: guest\n"),
  [...flowJobs, route, { ...route, id: "d" }]);
const flows = charts.model.sections.map(s => diagramSourcesIn(s.blocks)[0]);
assert.equal(flows[0], flows[1]);
assert.match(flows[0], /step1 --> step2[\s\S]+step1 --> step3[\s\S]+step2 --> step4[\s\S]+step3 --> step4/);
assert.match(flows[0], /step omitted/);
assert.doesNotMatch(flows[0], /Secret|--> X/);
assert.deepEqual(documentModel(docNote("- [[id:c]] {diagram}"), [seed, { ...chain, props: { steps: ["id:c", "id:a", "id:x"] } }]).diagnostics.map(d => d.code), ["cycle", "job", "missing"]);

// Acceptance: rebuilding re-reads both placements without mutating workspace records.
import { createHash } from "node:crypto";
const digest = value => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const collection = [mapped, templateNote(layouts), job, chain];
const initial = digest(collection);
const initialReport = documentModel(mapped, collection);
assert.equal(digest(collection), initial);
assert.equal(initialReport.model.sections.filter(s => s.title.includes("Renamed")).length, 3);
const edited = { ...job, title: "Altocumulus", parent_id: "Clouds", content: job.content.replace("Cool", "Brisk") };
const changed = collection.map(n => n === job ? edited : n);
const afterEdit = digest(changed);
const rebuilt = documentModel(mapped, changed);
assert.equal(digest(changed), afterEdit);
assert.equal(JSON.stringify(rebuilt.model.sections).split("Brisk").length, 3);
assert.equal(rebuilt.model.sections[3].blocks[0].label, "1");
const paragraphOf = text => ({ type: "paragraph", content: [{ type: "text", text }] });
const nested = (...content) => ({ type: "bulletList", content: [{ type: "listItem", content }] });
const procedure = { id: "sop", title: "SOP", content: JSON.stringify({ type: "doc", content: [
  paragraphOf("---"), paragraphOf("reportit: document"), paragraphOf("---"),
  nested(paragraphOf("Observe"), nested(paragraphOf("[[id:a]]"))),
] }) };
assert.deepEqual(documentModel(procedure, [edited]).model.toc, ["1 Observe", "1.1 Altocumulus"]);
const handbook = documentModel(docNote("- API\n  - [[id:a]]"), [{ ...seed, content: "~~~\nGET /weather\n~~~" }]);
assert.equal(handbook.model.sections[1].blocks[0].text, "GET /weather");
console.log("Document Builder acceptance passed.");

// Picker links must keep following the same note after a rename.
const pickerNotes = [
  { id: "n1", title: "Job B", props: { previousTitles: ["Job A"], aliases: ["job a"] } },
  { id: "n2", title: "Job C", props: JSON.stringify({ titleAliases: ["Third"], aliases: ["C task"] }) },
];
const pickerTree = (keys, notes = pickerNotes) =>
  documentTree(docNote(keys.map(key => "- [[" + key + "]]").join("\n")), notes).children;
assert.deepEqual(pickerTree(["Job A", "Job C|the C job", "job c", "Job C#Steps", "id:n1"])
  .map(node => node.note?.id), ["n1", "n2", "n2", "n2", "n1"]);
assert.deepEqual(pickerTree(["  JOB   a ", "third#Steps|label", "c task", "Job C#Steps"], [
  ...pickerNotes, { id: "literal", title: "Job C#Steps" },
]).map(node => node.note?.id), ["n1", "n2", "n2", "literal"]);
const collision = [...pickerNotes, { id: "other", title: " JOB  C ", props: { aliases: ["Job A"] } }];
assert.deepEqual(pickerTree(["Job C", "Job A#Steps"], collision).map(node => node.diagnostics),
  [["ambiguous"], ["ambiguous"]]);
assert.equal(pickerTree(["Job A"], [...collision, { id: "now", title: "job a" }])[0].note.id, "now");
const renamedTemplate = { ...templateNote(layouts), title: "New grid", props: '{"previousTitles":["Cards"]}' };
assert.equal(documentModel(mapped, [renamedTemplate, job, chain]).model.sections[0].blocks[0].kind, "fields");
const namedRoute = { ...chain, props: { steps: ["Job A", "Job C#Steps"] } };
const namedDoc = docNote("- [[Day]] {diagram}");
const namedJobs = pickerNotes.map(note => ({ ...note, type: "job" }));
const namedFlow = documentModel(namedDoc, [namedRoute, ...namedJobs]);
assert.match(diagramSourcesIn(namedFlow.model.sections[0].blocks)[0], /Job B[\s\S]+Job C/);
assert.equal(documentModel(namedDoc, [namedRoute, ...namedJobs, collision[2]]).diagnostics[0].code, "ambiguous");

// Template dates preserve the written calendar day, even near midnight.
const formattedRows = value => buildCards({
  job: { type: "keyValue", rows: [
    { label: "Day", from: "props.day", format: "date" },
    { label: "Items", from: "section.Sky", format: "list" },
  ] },
}, { ...job, props: { day: value }, content: "---\nkind: job\n---\n## Sky\nfirst\n\nsecond\n- third" })
  .sections[0].blocks[0].rows;
for (const [value, expected] of [
  ["2026-12-15", "2026-12-15"],
  ["2026-12-15 00:30", "2026-12-15"],
  ["2026-12-15T00:00:00+01:00", "2026-12-15"],
  ["2026-06-15 01:30", "2026-06-15"],
  [new Date(2026, 0, 5, 0, 30).getTime(), "2026-01-05"],
]) {
  assert.equal(formattedRows(value)[0].blocks[0].inline[0].text, expected, String(value));
}
assert.deepEqual(formattedRows("2026-12-15")[1].blocks[0].items.map(item => item.inline[0].text),
  ["first", "second", "third"]);

// Audience checks run before Mermaid drawing and Markdown rendering.
const markerDoc = docNote("- [[id:a]]", "profiles: " + JSON.stringify(profiles) + "\nprofile: guest\n");
const markerBuild = (body, profile = "guest") => documentModel(markerDoc, [
  { ...published, content: "---\naudience: public\n---\n" + body },
  { ...restricted, title: "CANARY_LINK" },
], { profile });
const markerText = [
  "## Spaced { audience: internal }", "CANARY_SPACED",
  "## Caps {Audience: internal}", "CANARY_CAPS",
  "## Shared", "- CANARY_PARENT {audience: internal}", "",
  "  - CANARY_NESTED_CHILD", "    - CANARY_GRANDCHILD", "- Visible sibling",
  "1. CANARY_ORDERED { AUDIENCE : internal }", "\tNested CANARY_TAB", "2. Visible numbered",
  "```mermaid", "A[[CANARY_LINK]] --> B[CANARY_MERMAID](id:b)", "```",
  "~~~", "[[CANARY_LINK|CANARY_CODE]] [CANARY_ID](id:b) (id:b)", "~~~",
].join("\n");
const publicMarkers = markerBuild(markerText), internalMarkers = markerBuild(markerText, "staff");
assert.ok(publicMarkers.model && internalMarkers.model);
for (const token of markerText.match(/CANARY_\w+/g)) {
  assert.ok(!JSON.stringify(publicMarkers.model).includes(token), token);
  assert.ok(JSON.stringify(internalMarkers.model).includes(token), token);
}
assert.match(JSON.stringify(publicMarkers.model), /Visible sibling.*Visible numbered/);
assert.doesNotMatch(JSON.stringify(publicMarkers.model), /audience|id:b/i);
assert.match(JSON.stringify(internalMarkers.model), /id:b/);
const filteredCharts = diagramSourcesIn(publicMarkers.model.sections[0].blocks);
assert.equal(filteredCharts.length, 1);
assert.doesNotMatch(filteredCharts[0], /CANARY|id:b/);
assert.ok(publicMarkers.diagnostics.some(d => d.code === "excluded"));
for (const invalid of ["{audience=internal}", "{audience: }", "{audience: internal} trailing",
  "{audience: internal} {audience: public}", "{audience: internal", "{bad audience: internal}"]) {
  const result = markerBuild("## Restricted " + invalid + "\nCANARY_INVALID");
  assert.equal(result.model, null, invalid);
  assert.ok(result.diagnostics.some(d => d.code === "syntax" && d.id === "a"));
}
console.log("Audience markers and fenced links passed.");

// Ordinary audience examples are content, including code on a structural line.
const unprofiledMarkers = body => documentModel(docNote("- [[id:a]]"), [{ ...seed, content: body }]);
for (const build of [markerBuild, unprofiledMarkers]) {
  for (const [body, expected] of [
    ['```json\n{"audience": "api://orders", "scope": "read"}\n```', "api://orders"],
    ["Set the `{audience}` parameter.", "{audience}"],
    ["Replace the {audience} placeholder.", "{audience}"],
    ["## Use `{audience: internal}`", "{audience: internal}"],
    ["- Example `{audience}`", "{audience}"],
    ["~~~\n## Example {audience=internal}\n~~~", "{audience=internal}"],
  ]) {
    const result = build(body);
    assert.ok(result.model && JSON.stringify(result.model).includes(expected), body);
  }
}
assert.ok(unprofiledMarkers("## Example {audience=internal}").model);
assert.doesNotMatch(JSON.stringify(unprofiledMarkers("## Example {audience: internal}").model), /audience/);
const filteredLabel = markerBuild('```mermaid\nflowchart TD\na["[[CANARY_LINK]]"] --> b["Public box"]\n```');
assert.doesNotMatch(JSON.stringify(filteredLabel.model), /CANARY/);
const [chartSource] = diagramSourcesIn(filteredLabel.model.sections[0].blocks);
assert.match(chartSource, /a\["\(omitted\)"\]/);
// Mermaid initialises DOMPurify at import time.
const { JSDOM } = await import("jsdom");
const chartDom = new JSDOM("");
try {
  globalThis.window = chartDom.window;
  globalThis.document = chartDom.window.document;
  const { default: mermaid } = await import("mermaid");
  assert.ok(await mermaid.parse(chartSource));
} finally {
  chartDom.window.close();
  delete globalThis.window;
  delete globalThis.document;
}
console.log("Audience examples and filtered Mermaid syntax passed.");

for (const [body, line] of [
  ["Rotate the keys nightly CANARY {audience: internal}", 4],
  ["> ## Ops {audience: internal}\n> CANARY", 4],
  ["> - CANARY step {audience: internal}", 4],
  ["| Host | Note |\n| --- | --- |\n| a | CANARY {audience: internal} |", 6],
  ["Ops {audience: internal}\n===\nCANARY", 4],
  ["First\nCANARY { AUDIENCE = internal } draft", 5],
  ["## Ops {audiance: internal}\nCANARY", 4],
  ["![Map](media/map.png) CANARY {audience: internal}", 4],
]) {
  const result = markerBuild(body);
  assert.equal(result.blocked, true, body);
  assert.equal(result.model, null);
  assert.ok(result.diagnostics.some(d => d.code === "syntax" && d.id === published.id &&
    d.title === published.title && d.line === line), body);
}
assert.ok(markerBuild("The audience is public.\nUse {audience}\nExample `{audience: internal}`").model);
assert.doesNotMatch(JSON.stringify(markerBuild("## Example `x` {audience: internal}\nCANARY").model), /CANARY/);
console.log("Misplaced audience directives blocked with source lines.");

for (const line of ["Set the {audience} parameter", "## The {audience} field",
  "- Fill {audience} placeholder", "Schedule {audit: quarterly}", "Plays {audio: on} at start",
  "Replace {audience} with yours.", "Set the {audience} parameter.",
  "{auditor: team}", "{audition: tomorrow}"]) {
  const result = markerBuild(line);
  assert.ok(result.model && JSON.stringify(result.model).includes(line.replace(/^(## |- )/, "")), line);
}
assert.ok(markerBuild("{audience} INTERNAL").blocked, "label in another profile, ignoring case");
assert.ok(markerBuild("{audience} Public").blocked, "label in the active profile, ignoring case");
assert.ok(markerBuild("{audience} private").model, "unknown final word is prose");
for (const typo of ["{audiences: internal}", "{audienc = internal}", "{audience}{internal}",
  "{{audience}: internal}", "{audience} internal", "{audiance: internal}"]) {
  const result = markerBuild("## Ops " + typo + "\nCANARY");
  assert.equal(result.model, null, typo);
  assert.ok(result.diagnostics.some(d => d.code === "syntax" && d.line === 4 &&
    d.title === published.title && d.detail.includes("{audience: label}")), typo);
}
const mismatch = markerBuild("## Ops {audience: Internal}\nCANARY");
assert.doesNotMatch(JSON.stringify(mismatch.model), /CANARY/);
assert.match(mismatch.diagnostics[0].detail, /internal instead of Internal/);
assert.ok(markerBuild("## Ops {audience}\nUse `{audiences: x}`").model);
const prefaced = documentModel(docNote("- Intro {unnumbered}\n  - About\n    - [[id:a]]\n- Skip {hidden}\n- Main"), [seed]);
assert.deepEqual(prefaced.model.toc, ["Intro", "About", "Renamed", "1 Main"]);
assert.equal(prefaced.diagnostics[0].severity, "info");
const opted = documentModel(docNote("- Intro {unnumbered}\n  - Start {numbered}\n    - Details\n  - End\n- Main"), []);
assert.deepEqual(opted.model.toc, ["Intro", "1 Start", "1.1 Details", "End", "2 Main"]);
const frontParts = settings => documentModel(docNote("- Main", 'history: [{"version":"A"}]\n' + settings + "\n"), []).model;
assert.deepEqual(frontParts("historyInContents: false").toc, ["1 Main"]);
assert.deepEqual(frontParts('parts: ["body","history"]').toc, ["1 Main", "Change history"]);
assert.deepEqual(frontParts('parts: ["body"]').parts, ["body"]);
assert.deepEqual(frontParts('parts: ["contents","body"]').toc, ["1 Main"]);
console.log("Audience typos, inherited numbering and document parts passed.");

// Read-only editor round trip. Only the test fixture simulates a paste.
import { settingsCatalog, settingsDraft, validateSettings, settingsApplied } from "./main.js";
{
const gridSource = { id: "grid", title: "Grid", content:
  '---\nreportit: template\nlayouts: {"job":{"type":"keyValue","rows":[{"label":"Cloud","from":"body"}]}}\n---' };
const atlasSource = { id: "atlas", title: "Atlas", content:
  '---\nreportit: document\ntemplate: Grid\nprofiles: {"guest":{"allow":["public"],"unknown":"block"}}\nprofile: guest\n---\n- [[Cirrus]]' };
const cirrus = { id: "sky", title: "Cirrus", props: '{"height":100}', content:
  "---\nkind: job\naudience: public\n---\n## Ice\nCrystals\n~~~\n## Ignored\n~~~" };
const settingsPool = [gridSource, atlasSource, cirrus, restricted, sharedChain];
for (const size of [1,40]) {
  const branch = "- Sky\n  - [[Cirrus]]\n  - [[Cirrus]] {ref}";
  const root = {...atlasSource,content:atlasSource.content.replace("- [[Cirrus]]",Array(size).fill(branch).join("\n"))};
  const notes = [root,gridSource,cirrus];
  const before = JSON.stringify(notes);
  const migrated = importDocument(root,notes);
  assert.deepEqual(migrated.diagnostics,[]);
  assert.equal(migrated.doc.items[0].children[1].noteId,"sky");
  const expected = documentModel({...root,content:root.content.replaceAll(" {ref}","")},notes);
  assert.deepEqual(builderModel(migrated.doc,notes).model,expected.model);
  assert.equal(JSON.stringify(notes),before);
  assert.ok(importDocument(root,[root,gridSource]).diagnostics.some(d=>d.code==="missing"));
}
const catalog = settingsCatalog(settingsPool);
assert.deepEqual([...catalog.labels], ["public", "internal"]);
assert.deepEqual(catalog.targets.map(o => o.key), ["layouts", "profiles"]);
assert.deepEqual([...catalog.kinds.get("job")], ["title", "body", "props.height", "props.kind", "props.audience", "section.Ice"]);
assert.ok(!catalog.kinds.get("chain").has("props.height"));
const grid = settingsDraft(gridSource, "layouts");
const guestForm = settingsDraft(atlasSource, "profiles");
const checkDraft = value => validateSettings(value, catalog);
const simulatePaste = (note, draft) => {
  const { line, errors } = checkDraft(draft);
  assert.equal(errors.size, 0);
  assert.ok(!settingsApplied(note, draft.key, line));
  const applied = { ...note, content: note.content.replace(/^.*: \{.*$/m, () => line) };
  assert.ok(settingsApplied(applied, draft.key, line));
  const reloaded = settingsDraft(applied, draft.key);
  assert.deepEqual(reloaded.entries, draft.entries);
  assert.equal(reloaded.active, draft.active);
  assert.equal(checkDraft(reloaded).line, line);
  assert.equal(settingsApplied({ ...applied, content: applied.content.replace(line, line + "\n" + line) }, draft.key, line), false);
  assert.equal(settingsApplied(null, draft.key, line), false);
  return applied;
};
const gridEdit = structuredClone(grid);
gridEdit.entries[0].value.rows[0].label = "Details";
gridEdit.entries[0].value.rows.unshift({ label: "Ice", from: "section.Ice", optional: true, format: "list" });
const pastedGrid = simulatePaste(gridSource, gridEdit);
const profileEdit = structuredClone(guestForm);
profileEdit.entries[0].value.allow.push("internal");
profileEdit.entries[0].value.omitted = "drop";
const pastedAtlas = simulatePaste(atlasSource, profileEdit);
const editedModel = documentModel(pastedAtlas, [pastedGrid, cirrus]);
assert.deepEqual(editedModel.diagnostics, []);
assert.deepEqual(editedModel.model.sections[0].blocks[0].rows.map(row => row.label), ["Ice", "Details"]);
assert.deepEqual(settingsDraft(gridSource, "layouts"), grid);
assert.deepEqual(settingsDraft(atlasSource, "profiles"), guestForm);
const invalidDraft = (original, path, change) => {
  const draft = structuredClone(original);
  change(draft.entries[0].value, draft.entries);
  const { line, errors } = checkDraft(draft);
  assert.ok(errors.has(path), path);
  assert.equal(line, "");
};
invalidDraft(grid, "entries", (_, entries) => entries.pop());
invalidDraft(grid, "0.name", (_, entries) => entries[0].name = "absent");
invalidDraft(grid, "0.name", (_, entries) => entries.push(entries[0]));
invalidDraft(grid, "0.type", value => value.type = "html");
for (const width of ["", "abc", 9, 91, "1e1", null]) invalidDraft(grid, "0.width", value => value.width = width);
invalidDraft(grid, "0.rows", value => value.rows = []);
invalidDraft(grid, "0.diagram", value => value.diagram = "true");
for (const [key, value] of [["from", "props.absent"], ["from", "section.Ignored"], ["from", "bad.path"],
  ["format", "raw"], ["optional", "yes"], ["label", "   "]]) {
  invalidDraft(grid, "0.rows.0." + key, layout => layout.rows[0][key] = value);
}
invalidDraft(guestForm, "0.name", (_, entries) => entries[0].name = "");
invalidDraft(guestForm, "active", (_, entries) => entries[0].name = "other");
invalidDraft(guestForm, "0.unknown", value => value.unknown = "allow");
invalidDraft(guestForm, "0.omitted", value => value.omitted = "hide");
for (const labels of [[], ["public", "public"], ["unknown"]]) invalidDraft(guestForm, "0.allow", value => value.allow = labels);
for (const raw of ["{", "[]", '{"job":{"rows":[]},"job":{"rows":[]}}', '{"job":{"rows":[],"rows":[]}}', '{"job":{"rows":[],"extra":1}}', '{"job":{"rows":[null]}}']) {
  assert.ok(settingsDraft({ ...gridSource, content: "---\nreportit: template\nlayouts: " + raw + "\n---" }, "layouts").error);
}
assert.ok(settingsDraft(atlasSource, "layouts").error);
assert.ok(settingsDraft({ ...atlasSource, content: atlasSource.content.replace("profiles:", "profiles: {}\nprofiles:") }, "profiles").error);
assert.ok(settingsDraft({ ...atlasSource, content: atlasSource.content.replace('["public"]', '"public"') }, "profiles").error);
assert.equal(settingsApplied(gridSource, "layouts", ""), false);
const newDocSettings = settingsDraft(docNote("- Intro"), "profiles");
assert.ok(checkDraft(newDocSettings).errors.has("entries"));
for (const width of [10, 90, 16, 20]) {
  const draft = structuredClone(grid);
  draft.entries[0].value.width = String(width);
  assert.ok(checkDraft(draft).line.includes('"width":' + width));
}
assert.ok(source.slice(source.indexOf("function settingsEditor(")).includes("context.ui.mountSelect("));
console.log("Read-only settings forms, validation and paste checks passed.");
}

{
  const open = { id: "open", title: "Open", content: [
    "---", "audience: public", 'assets: {"media/x.png":"confidential"}', "---",
    "## Ops { Audience : internal }", "- Task {audience: team}",
    "![Sky](media/y.png) {audience: images}", "1. Day {audience: team}",
    "~~~", "## Example {audience: fenced}", "~~~", "## Example `{audience: inline}`",
    "Prose {audience: misplaced}", "## Invalid {audience: a} {audience: b}",
  ].join("\n") };
  const labels = settingsCatalog([open]);
  assert.deepEqual([...labels.labels].sort(), ["confidential", "images", "internal", "public", "team"]);
  const line = 'profiles: {"guest":{"allow":["public"]},"staff":{"allow":["internal","confidential","legacy"]}}';
  const draft = settingsDraft(docNote("- [[Open]]", line + "\nprofile: guest\n"), "profiles");
  assert.equal(validateSettings(draft, labels).line, line);
  assert.ok(draft.savedLabels.has("legacy") && !labels.labels.has("legacy"));
  draft.entries[0].value.allow.push("team", "images");
  assert.deepEqual(validateSettings(draft, labels).errors, new Map());
  draft.entries[1].value.allow.pop();
  assert.ok(draft.savedLabels.has("legacy"));
  assert.ok(!validateSettings(draft, labels).line.includes("legacy"));
  for (const key of ["audince", "audeince", "adience", "audinces", "auXXence"]) {
    for (const delimiter of [":", "="]) {
      const bad = markerBuild("## CANARY {" + key + delimiter + " InTeRnAl}");
      assert.equal(bad.model, null, key);
      assert.ok(bad.diagnostics.some(d => d.code === "syntax" && d.line === 4));
      const text = "{" + key + delimiter + " unrelated}";
      assert.ok(JSON.stringify(markerBuild("## Example " + text).model).includes(text));
    }
  }
  assert.ok(markerBuild("## Sample {auXXXnce: internal}").model);
  assert.ok(markerBuild("## Example `{adience: internal}`\n~~~\n{audince: internal}\n~~~").model);
  console.log("Profile label sources, saved labels and audience spelling checks passed.");
}

import { builderModel, importDocument } from "./main.js";
{
  const row = (type, values) => ({type:"tableRow", content:values.map(text=>({type,content:[
    {type:"paragraph",content:[{type:"text",text}]}
  ]}))});
  const content = JSON.stringify({type:"doc",content:[{type:"table",content:[
    row("tableHeader",["Version","Date","Author","Comment"]),
    row("tableCell",["A","2026-03-01","Fern","Pink | white"])
  ]}]});
  const table = renderMarkdown(tiptapToMarkdown(content))[0];
  assert.equal(table.head.length,4);
  assert.equal(table.rows[0][3][0].text,"Pink | white");
  const result = builderModel({title:"Journal",items:[],historyId:"h"},[{id:"h",type:"note",title:"Log",content}]);
  assert.equal(result.model.history.blocks[0].rows[0][3][0].text,"Pink | white");
}
{
  const note = (id, audience) => ({id,type:"note",title:id,content:journal(id, id === "Rose" ? "Fern" : "Rose"),props:{audience}});
  const notes = [note("Fern","team"),note("Rose","guest"),{id:"revisions",title:"Ledger",type:"note",
    content:"| Version | Date | Author | Comment |\n| --- | --- | --- | --- |\n| A | 12.02.29 | Iris | Draft |\n| B | 13.02.29 | Iris | Final |"}];
  const placement = (noteId,uid) => ({noteId,uid,children:[]});
  const branch = {chapter:true,uid:"sky",label:"Sky",children:[placement("Fern","f"),placement("Rose","a")]};
  const doc = {title:"Garden",historyId:"revisions",items:[branch,placement("Rose","b")],profiles:{guest:{allow:["guest"]}},profile:"guest"};
  const model = () => builderModel(doc,notes).model;
  assert.deepEqual(model().toc,["Change history","1 Sky","1.1 Rose","2 Rose"]);
  assert.equal(model().cover.description,"B");
  assert.equal(model().history.blocks[0].rows.length,2);
  branch.numbered=false;
  assert.deepEqual(model().toc,["Change history","Sky","Rose","1 Rose"]);
  branch.children[1].numbered=true;
  assert.deepEqual(model().toc,["Change history","Sky","1 Rose","2 Rose"]);
  doc.depth=1;
  doc.order=["body","history","contents","cover"];
  doc.version="C";
  assert.deepEqual(model().toc,["Sky","2 Rose","Change history"]);
  assert.equal(model().cover.description,"C");
  doc.omit=["cover","history"];
  assert.deepEqual(model().parts,["body","contents"]);
  console.log("Builder numbering, repeat, profile, history and part order passed");
}

// NO-388: block-type hiding rules, document properties and the job-note case.
import { blocksIn, hideBlocks, documentPropertyKeys, BLOCK_KINDS } from "./main.js";
{
  const fence = "```";
  const jobBody = [
    "## Description",
    "Copies the harbour ledger to the archive every half hour and keeps the last seven runs.",
    fence + "sql", "SELECT * FROM ledger WHERE day = today;", fence,
    "Between the queries the archive is checked for space.",
    fence + "xml", "<job><step>copy</step></job>", fence,
    fence + "mermaid", "flowchart LR", "  A --> B", fence,
    fence + "compare", "old", "=====", "new", fence,
    fence + "notible", "type: task", fence,
    fence, "plain code", fence,
    "![shot](media/11111111-2222-3333-4444-555555555555.png)",
    "Inline![pic](media/11111111-2222-3333-4444-555555555556.png)text",
    "> A quoted remark",
    "> on two lines",
    "---",
    "| A | B |", "| --- | --- |", "| 1 | 2 |",
    "- [ ] open item", "  continued", "- [x] done item", "- plain item",
    "::: columns", "left side", "right side", ":::",
    "## Notes",
    "Closing paragraph.",
    "",
    journal("Ledger", "Archive"),
  ].join("\n");
  const kinds = text => blocksIn(text).map(b => b.kind + (b.lang ? ":" + b.lang : ""));
  const all = kinds(jobBody);
  for (const kind of BLOCK_KINDS) assert.ok(all.some(k => k.split(":")[0] === kind), "fixture has " + kind);
  const headings = text => renderMarkdown(text).filter(b => b.kind === "heading").length;
  const blockCount = text => renderMarkdown(text).length;
  for (const kind of BLOCK_KINDS) {
    const { text, removed } = hideBlocks(jobBody, [{ type: "block", block: kind }]);
    assert.ok(removed > 0, kind + " removed");
    const left = kinds(text);
    assert.ok(!left.some(k => k.split(":")[0] === kind), kind + " gone");
    assert.equal(left.length, all.length - all.filter(k => k.split(":")[0] === kind).length, kind + " leaves the rest");
    assert.equal(headings(text), headings(jobBody), kind + " keeps headings");
    assert.ok(!renderMarkdown(text).some(b => b.kind === "para" && !b.inline.length), kind + " leaves no empty paragraph");
    assert.ok(blockCount(text) <= blockCount(jobBody), kind + " adds no blocks");
  }
  // By language: sql goes, xml and the plain block stay; Mermaid is not a code block.
  const sqlOnly = kinds(hideBlocks(jobBody, [{ type: "block", block: "code", lang: "sql" }]).text);
  assert.ok(!sqlOnly.includes("code:sql") && sqlOnly.includes("code:xml") && sqlOnly.includes("code"));
  const noCode = kinds(hideBlocks(jobBody, [{ type: "block", block: "code" }]).text);
  assert.ok(noCode.includes("mermaid:mermaid") && noCode.includes("compare:compare") && noCode.includes("query:notible"));
  assert.ok(!noCode.some(k => k.startsWith("code")));
  // No gap merges two paragraphs, and a hidden checklist item keeps its list whole.
  const split = renderMarkdown(hideBlocks("one\n" + fence + "sql\nx\n" + fence + "\ntwo", [{ type: "block", block: "code" }]).text);
  assert.deepEqual(split.map(b => b.kind), ["para", "para"]);
  const list = renderMarkdown(hideBlocks("- a\n- [ ] b\n  more\n- c", [{ type: "block", block: "task" }]).text);
  assert.equal(list.length, 1);
  assert.deepEqual(list[0].items.map(i => i.inline[0].text), ["a", "c"]);
  assert.equal(hideBlocks(jobBody, []).text, jobBody);
  assert.equal(hideBlocks("Inline![pic](media/x.png)text", [{ type: "block", block: "image" }]).text, "Inline text");

  const job = { id: "job", type: "note", title: "Nightly ledger export", content: jobBody,
    props: { kind: "job", cf_sched: "30 min", owner: "Iris", _customFields: [{ key: "cf_sched", label: "Scheduled" }] } };
  const keys = documentPropertyKeys([{ fields: job.props }]);
  assert.deepEqual([...keys], [["kind", "Kind"], ["cf_sched", "Scheduled"], ["owner", "Owner"]]);
  const doc = { title: "Jobs", items: [{ uid: "j", noteId: "job", children: [] }], properties: ["cf_sched"],
    profiles: { client: { name: "Klient", allow: [], rules: [{ type: "block", block: "code" }] } }, profile: "client" };
  const section = d => builderModel(d, [job]).model.sections[0];
  const text = s => JSON.stringify(s.blocks);
  const client = section(doc);
  assert.deepEqual(client.properties, [{ label: "Scheduled", value: "30 min" }]);
  assert.match(text(client), /harbour ledger/);
  assert.doesNotMatch(text(client), /SELECT|<job>|plain code/);
  assert.match(text(client), /flowchart/, "Mermaid stays unless its own rule hides it");
  const full = section({ ...doc, profile: "" });
  assert.deepEqual(full.properties, [{ label: "Scheduled", value: "30 min" }]);
  assert.match(text(full), /SELECT/);
  assert.match(text(full), /<job>/);
  // A template row from props.X prints the value once, and the field rule hides both.
  const layouts = { job: { type: "keyValue", width: 30, rows: [
    { id: "r1", label: "When", from: "props.cf_sched" }, { id: "r2", label: "What", from: "section.Description" }] } };
  const templated = section({ ...doc, layouts });
  assert.deepEqual(templated.properties, []);
  assert.equal(templated.blocks[0].rows[0].label, "When");
  assert.doesNotMatch(text(templated), /SELECT/, "section rows read the stripped body");
  assert.match(text(templated), /harbour ledger/);
  const fieldHidden = { ...doc, layouts, profiles: { client: { ...doc.profiles.client, rules: [{ type: "field", name: "cf_sched" }] } } };
  assert.deepEqual(section(fieldHidden).blocks[0].rows.map(r => r.label), ["What"]);
  assert.deepEqual(section({ ...fieldHidden, layouts: undefined }).properties, []);
  // Documents saved before 0.9.0 have no property list and print as before.
  const old = { ...doc, profile: "" };
  delete old.properties;
  assert.deepEqual(section(old).properties, []);
  assert.match(text(section(old)), /SELECT/);
  // Core's columns block prints as two cells, not as raw ::: markers.
  const cols = renderMarkdown("before\n::: columns\nLeft *cell*\n\nRight cell\n:::\nafter");
  assert.deepEqual(cols.map(b => b.kind), ["para", "columns", "para"]);
  assert.equal(cols[1].cells.length, 2);
  assert.ok(!JSON.stringify(cols).includes(":::"));
  console.log("NO-388 block hiding, document properties and the job-note case passed");
}
