# ReportIt

Assemble chosen notes, issues and tasks — any types, any order — into one
uniform report with a title you set, and print it to PDF.

It never changes your notes. It reads their titles and bodies and lays them
out as a coherent document: a cover, a table of contents, one section per
object, consistent typography. For a client or a manager, not a raw export.

## Using it

**ReportIt** in the navigation opens the builder.

- **Left — the workspace.** Every object, filtered by type (click the chips),
  by container, or by a title search. Tick the ones the report should contain
  — mix types freely; a "cycle report" can hold tasks and issues from one
  project.
- **Right — the report.** The ticked objects, in order. Drag the `⠿` grip to
  reorder, `×` to drop one. Set a **title** (required) and an optional short
  **description** for the cover.
- **Page footer (optional).** A short note (e.g. `Confidential`) and/or a
  small logo, repeated at the foot of every page. The logo is read from a
  local image file in the browser — nothing is uploaded and nothing is kept
  past the app session. Leave both blank for no footer.
- **Generate report** builds the document and shows it as a preview.
- **Print / Save as PDF** opens the print dialog. Pick "Save as PDF".
- **Edit selection** goes back to the builder with your picks intact.

Nothing is saved. Each run starts from an empty selection.

## What it does to the content

The plugin reformats presentation, never substance:

- **Headings** in a note are pushed down two levels, so they nest under the
  section's own heading (`#` in a note becomes `<h3>` in the report). Anything
  past `<h6>` is flattened to `<h6>`.
- **Links and `[[wikilinks]]`** are reduced to their visible text — a printed
  report has nothing to click.
- **Task checkboxes** (`- [ ]` / `- [x]`) are drawn as a small box, ticked or
  not, matching the note.
- **Images** (`![alt](media/…)`) are embedded from the pasted-image store,
  provided you have enabled **Settings → Plugins → Access → "Let plugins read
  pasted images"**. Without it, or for an image that cannot be read, the spot
  shows `[image unavailable]`. SVG images are not embedded (they can carry
  script). External `http://` images are not fetched (the plugin has no
  network access).
- Bold, italic, inline `code`, fenced code blocks, blockquotes, ordered and
  unordered lists, `==highlight==` and `---` rules all render.
- Markdown tables repeat column headers on subsequent pages. A row taller
  than a sheet continues across as many sheets as needed.

## The document

- A4, ~18 mm margins (as `.rp-doc` padding), always light (black on white)
  regardless of the app theme.
- Serif body (Georgia), sans headings.
- The cover and contents start on separate pages. Contents can span several
  pages. **Each note on a new page** is the default. Choose **Continuous flow**
  below the selected notes to let the next heading follow the previous note
  on the same sheet. ReportIt remembers this choice for the current session.
- Section header: the note's title, and its type in small grey letters.
- No `props` — no status, dates or assignee. Title and body only.
- `@page` margin is `0`, so Chromium prints no header or footer of its own
  (no `tauri.localhost`, no date, no page number). The only footer is the
  optional note/logo above.

## Permissions

| Permission | Why |
|---|---|
| `data.read` | list objects and read their `content` |
| `media.read` | the bytes of a pasted image referenced in a note, to embed it (new in API 1.14; gated on the user's "Let plugins read pasted images" switch) |
| `workspace.ui` | the ReportIt screen |

No `network`, no `data.write`. Nothing leaves the machine.

## How it works

- One `main.js`, no build step, no dependencies. Markdown is parsed to a plain
  AST by a ~150-line parser (the subset above; everything else degrades to a
  paragraph). The AST is turned into DOM with `createElement`/`textContent` —
  never a markup string, because titles and bodies are untrusted text.
- Images are read with a small concurrency and a 48 MB aggregate budget;
  past it, the rest render as placeholders and the preview says so.
- Printing reparents the document to a top-level element under `<body>` so it
  escapes every scrolling/clipping ancestor and the print engine can paginate
  it, then restores it on `afterprint`.

## Check

```
node plugins/notible-reportit/self-check.mjs
```

Covers the pure functions — inline parsing (links reduced to text, no
emphasis inside code), every block kind, heading normalisation in one pass,
media-reference collection (svg / non-uuid / remote excluded), the MIME map,
and the report model — plus source assertions for the DOM layer and the
print flow.

For the full-size synthetic PDF check, make `playwright-core` available to
Node and run `node plugins/notible-reportit/layout-check.mjs` with Edge installed.
Set `CHANNEL=chrome` to use Chrome. Pass a saved copy of the previous release's
`main.js` as the first argument to compare the default model, DOM and geometry
against that release. Without it the check compares explicit and implicit
defaults. The fixture supplies column widths and paragraph whitespace via CSS.
The Windows memory figure is the largest individual renderer peak working set.

## Install

In Notible: **Settings -> Plugins -> Market**, then install "ReportIt".
This repo is the source; the market pulls `plugin.json` + `notible.reportit.zip` from the latest GitHub Release.

## Document notes

Start a Markdown note with `---`, one field per line, and a closing `---`.
Set `reportit: document`. Add title, template, profile and flow as needed.
Use plain strings or JSON on a single line for structured values. Flow defaults
to continuous. Use `flow: pages` for separate chapters.

Write an indented list of groups (`- Sky`) and links (`- [[id:a]]` or
`- [Sky](id:a)`). IDs survive moves and renames. Picker links such as `[[Title|label]]` ignore the display label, case and
extra whitespace. A current title wins over a previous title, alias or bare ID.
ReportIt tries the full name first, then drops a trailing `#Heading` if needed.
Multiple notes at the same rank produce an ambiguity warning. Templates and
chain steps use the same lookup with plain names or `id:…` values. Append `{title: "Blue", ref, hidden, unnumbered, diagram}` using
only the options needed. A hidden branch is skipped. Nested documents are
rejected to prevent cycles. Maximum depth is 12. The serializable tree stores
source metadata, ordered children, a unique placement id, resolved note,
options and diagnostics per item.

A note with `reportit: template` supplies a single JSON `layouts` field keyed
by kind or object type. Select it with `template: Cards` or `template: id:tpl`.
Example field for a job with a Sky heading:

    layouts: {"job":{"type":"keyValue","width":16,"rows":[{"label":"Sky","from":"section.Sky"},{"label":"Codes","from":"props.codes","format":"list","optional":true}]}}

Width is a percentage (10–90, default 20). Other sources are title and body.
Formats are text (Markdown), list and date (ISO). Repeats use the full layout
unless marked ref, which links to the first full placement.

Numbers follow visible list positions. A group marked `{unnumbered}` passes
that setting to its descendants. Use `{numbered}` to resume numbering in
a branch. An introductory group and its unnumbered children consume no numbers.
Cover fields are title, subtitle, version and date. Choose logos in the panel.
Set `depth` for the contents. By default the order is cover, contents,
history (if present), body. An explicit `parts` list prints only the listed
parts in that order. For example, `parts: ["history","body"]` skips the cover
and contents. Use `historyInContents: false` to keep the history table off
the contents page. Edit the history manually:

    history: [{"version":"1","date":"2026-02-01","author":"Editor","comment":"First draft"}]

### Audience

    profiles: {"guest":{"allow":["public"],"unknown":"block"},"staff":{"allow":["public","internal"]}}
    profile: guest

Label source notes with `audience: public` or `audience: internal`. With
unknown set to block, missing note labels stop generation. Append
`{audience: internal}` to a heading (including its subsections), a standalone
image line or a list item (including all indented children). The marker keyword
ignores case and spacing. Label values must match the profile exactly.
With a profile, only one trailing marker is allowed on a Markdown # heading,
list item or standalone image. A misplaced, malformed or repeated directive
blocks generation with a syntax diagnostic naming the source note and line.
This includes directives in paragraphs, quotes, table cells and setext headings.
Inline code and fenced code are literal examples. The word audience and the
bare `{audience}` placeholder are ordinary text. With a profile, near misses
such as `{audiences: internal}` and `{audience}{internal}` block generation.
A final word after `{audience}` blocks only when it matches a label in any
document profile, ignoring case. For example, `{audience} internal` blocks
if a profile allows `internal`. For keys within two single-character edits of
`audience` or `audiences`, a known label after `:` or `=` also blocks generation.
Use inline code for literal examples. Without profiles, valid
markers are stripped and all audiences are included. Profile filtering replaces excluded wiki and ID
links inside Mermaid and ordinary code fences with a neutral label. Assets can also be labelled by path with
`assets: {"media/example.png":"internal"}`. Unmarked content inherits its
note's visibility. Use supported local links for references. The document
cover, history, group titles and template labels are shared across profiles.

### Chain diagrams

In a chain note set `kind: chain` and
`steps: ["id:a",["id:b","id:c"],"id:d"]`. Each ID or title points to a job
(`kind: job`). The nested array runs in parallel (up to 12 jobs).
A repeated ID is another occurrence, never an edge back. Self-links are
errors. Use `{diagram}` on the placement or `"diagram":true` in its layout.
Excluded jobs use neutral boxes unless the profile sets `"omitted":"drop"`.
Mermaid source prints if drawing is unavailable.

## Document mode

Open **ReportIt → Document → New document**. Create the three notes below, using each heading as its title. The lines between the two `---` rules are settings. The list below them sets the chapter order. Type `[[` to pick a note by title. The link still works after a rename.

Reopen ReportIt, choose **Document → Atlas → guest → Preview document**. Under Sky, the first Cirrus link prints the Cloud row from Grid. The second prints a reference. Check diagnostics before saving the PDF.

## Tryb Dokument

Otwórz **ReportIt → Dokument → Nowy dokument**. Utwórz trzy poniższe notatki. Użyj nagłówków jako tytułów. Wiersze między dwiema liniami `---` to ustawienia. Lista poniżej określa kolejność rozdziałów. Wpisz `[[`, aby wybrać notatkę po tytule. Link działa także po zmianie tytułu.

Otwórz ponownie ReportIt i wybierz **Dokument → Atlas → guest → Podgląd dokumentu**. W rozdziale Sky pierwszy link do Cirrus tworzy wiersz Cloud według szablonu Grid. Drugi wyświetla odsyłacz. Przed zapisaniem PDF sprawdź diagnostykę.

### Atlas

```
---
reportit: document
template: Grid
profiles: {"guest":{"allow":["public"],"unknown":"block"}}
profile: guest
---
- Sky
  - [[Cirrus]]
  - [[Cirrus]] {ref}
```

### Grid

```
---
reportit: template
layouts: {"job":{"type":"keyValue","rows":[{"label":"Cloud","from":"body"}]}}
---
```

### Cirrus

```
---
kind: job
audience: public
---
Ice crystals.
```

### Release notes / Informacje o wydaniu

0.2.0 adds read-only Document mode with PDF preview, profiles, tables and diagrams. Quick report remains the default. Since 0.2.1, picker links follow renamed notes.

Wersja 0.2.0 dodaje tryb Dokument z podglądem PDF, profilami, tabelami i diagramami. Szybki raport pozostaje domyślny. Wtyczka nie zmienia notatek. Od wersji 0.2.1 linki wybrane z listy działają też po zmianie tytułu.

### Editing templates and profiles

In Document mode expand **Edit templates and profiles** and choose a source note.
Use the kind picker to see fields and headings from existing notes. Set a width
from 10 to 90 percent. Move rows up or down. In a profile, select existing
audience labels and choose how to handle unlabelled notes and excluded steps.
Chips include labels on notes, headings, list items, images and assets.
Labels found only in this document's profiles are marked **Not found on notes**
and retained until you remove them. Correct errors beside the fields before copying. The form only supports keyValue
layouts. Keep the active profile name until you change the document's profile
setting. Generation checks values on individual placements.

Choose **Copy**, then **Open note**. Replace the matching `layouts:` or
`profiles:` line between the two `---` rules, or add it if missing.
Return to the editor and choose **Check applied**. ReportIt rereads the source
and compares the last copied line exactly. It never writes to the note.
Only the last copy is remembered during this session.

### Edycja szablonów i profili

W trybie Dokument rozwiń **Edytuj szablony i profile** i wybierz notatkę.
Rodzaj notatki określa dostępne pola i nagłówki. Wybierz szerokość od 10 do
90 procent i ustaw kolejność wierszy. W profilu wskaż etykiety odbiorców,
zasady dla notatek bez etykiety i sposób pokazywania wykluczonych kroków.
Lista zawiera etykiety notatek, nagłówków, elementów listy, obrazów i zasobów.
Etykiety obecne tylko w profilach dokumentu mają opis **Nie znaleziono w notatkach**
i pozostają zaznaczone do czasu ich usunięcia. Popraw błędy wskazane przy polach. Formularz obsługuje tylko układy keyValue.

Kliknij **Kopiuj**, a potem **Otwórz notatkę**. Zastąp lub dodaj wiersz
`layouts:` albo `profiles:` między liniami `---`. Wróć do edytora i kliknij
**Sprawdź, czy zastosowano**. ReportIt ponownie odczyta notatkę i sprawdzi
dokładną zgodność z ostatnim wierszem skopiowanym w tej sesji. Wtyczka
nie zapisuje zmian w notatce.
