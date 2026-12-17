# ReportIt

Assemble chosen notes, issues and tasks — any types, any order — into one
uniform report with a title you set, and print it to PDF.

ReportIt reads notes without changing them. Document Builder saves its configuration and sample content in plugin data.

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
  pages. **Each note on a new page** is the default. Turn it off
  under **Report details** or **Page layout** to let the next heading follow the previous note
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
| `pluginData` | versioned documents in the workspace database |

ReportIt requests no network permission. Compatible sync plugins can transfer saved documents.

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
The history PDF check uses `pdftotext` from Git for Windows or PATH on other systems. Set `PDFTOTEXT` to override its location.
Set `CHANNEL=chrome` to use Chrome. Pass a saved copy of the previous release's
`main.js` as the first argument to compare the default model, DOM and geometry
against that release. Without it the check compares explicit and implicit
defaults. The fixture supplies column widths and paragraph whitespace via CSS.
The Windows memory figure is the largest individual renderer peak working set.

## Install

In Notible: **Settings -> Plugins -> Market**, then install "ReportIt".
This repo is the source; the market pulls `plugin.json` + `notible.reportit.zip` from the latest GitHub Release.

## Quick report

Open the filter in search to choose types and select all matching results. Choose notes, tasks or issues, set a title, then choose Generate report and check the pages before printing to PDF.

## Document Builder v2

1. Open ReportIt → Document. Choose **Start with an example** to open Weather journal with two built-in observations. Preview it and print to PDF without creating notes. For your own document, enter a title and choose **+ Empty chapter**.
2. Find notes by title or narrow the list by workspace, project and folder. Drag a note before a row or use + to append it. Open ⋯ to reorder or indent. A checkmark adds another copy. Ctrl K searches the side menu. Moving a chapter moves its children. Each repeat prints in full and follows the original note even if you rename it.
3. Switch Numbered off for a preface. Its children inherit that choice until you opt in. Chain diagram uses the order of child notes with kind job or zadanie. Use Description note to give a chapter its own text.
4. Open **Templates**, choose job and create a template. Add a row, name it Observation and choose body as its source. Check the sample. Each note kind has one template per document. Without one you get the note text. Under **Properties**, choose properties to print under each note's heading.
5. Under **Profiles**, add a profile. On means visible. Switch off a row, a heading with its content, notes matching a property, a property itself, or a block type such as code (all or one language), images or tables. A count of zero appears in orange. Full includes everything. Check the preview after switching profiles. Lines mentioning a hidden note title can also disappear.
6. In **Cover & contents**, click a part to omit or restore it. Use the arrows to change the order. Contents depth limits the headings listed. In **Change history**, choose an ordinary history note with a Markdown table. Use four columns in this order.

| Version | Date | Author | Comment |
| --- | --- | --- | --- |
| R1 | 2029-03-16 | Iris | First observations |

The last row supplies the cover version unless you set Version override. Check the profile and click Preview document. A missing note blocks export until restored or removed from the tree.

**Insert typical rows** adds properties and headings from placed notes of the selected kind. Remove unwanted rows and mark occasional ones Optional. Body includes all sections. **Copy templates from…** imports missing kinds and keeps existing templates. Click a heading in the preview outline to jump to its page, or choose **Full width** to hide the outline.

Documents, templates and profiles autosave together in the workspace database. Backups and compatible sync plugins include them. On an edit conflict, save a copy to keep your changes or reload the other version. Deleting a document leaves the source notes intact.

### Document notes · Experimental

For a 0.2 or 0.3 document, expand Document notes and choose Import beside its name. Links become note IDs. Template rows, audience profiles and nesting carry over. References become full repeats. Resolve reported errors in the originals and retry. ReportIt lists the original configuration notes after import. You can delete unused ones yourself. Keep shared templates.

## Szybki raport

Filtr w wyszukiwarce pozwala wybrać typy i zaznaczyć wszystkie wyniki. Wybierz notatki, zadania lub zgłoszenia, podaj tytuł i wygeneruj raport. Sprawdź strony przed wydrukiem do PDF.

## Kreator dokumentów v2

1. Otwórz ReportIt → Dokument. **Zacznij od przykładu** otwiera Dziennik pogody z dwiema obserwacjami. Możesz wyświetlić podgląd i wydrukować dokument do PDF bez tworzenia notatek. Aby zacząć samodzielnie, wpisz tytuł i kliknij **+ Pusty rozdział**.
2. Szukaj po tytule lub filtruj według obszaru roboczego, projektu i folderu. Przeciągnij notatkę przed wybrany wiersz albo dodaj ją na końcu przyciskiem +. W menu ⋯ zmienisz kolejność i wcięcie. Znacznik wyboru dodaje kolejną kopię. Ctrl K przeszukuje menu boczne. Rozdział przenosi się razem z zawartością. Powtórzenie drukuje się w całości. Zmiana tytułu nie zrywa połączenia.
3. Wybierz Bez numeru dla wstępu. Pozycje podrzędne dziedziczą ten wybór, ale możesz włączyć numerację osobno. Diagram łańcucha pokazuje kolejność zadań z właściwością kind równą job lub zadanie. Notatka z opisem dodaje tekst do rozdziału.
4. W sekcji **Szablony** wybierz job, utwórz szablon i dodaj wiersz Obserwacja ze źródłem body. Sprawdź przykład. Jeden szablon dotyczy wszystkich notatek danego rodzaju w dokumencie. Bez szablonu drukuje się tekst. W sekcji **Właściwości** wybierz właściwości drukowane pod nagłówkiem każdej notatki.
5. W sekcji **Profile** utwórz profil. Włączony przełącznik oznacza widoczność. Wyłącz go, aby ukryć wiersz, nagłówek z treścią, notatki według wartości właściwości, samą właściwość albo typ bloku, np. kod (cały lub w jednym języku), obrazy czy tabele. Pomarańczowe zero oznacza brak dopasowań. Profil Pełny pokazuje wszystko. Sprawdź podgląd po zmianie profilu. Mogą zniknąć także wiersze z tytułem ukrytej notatki.
6. W sekcji **Okładka i spis treści** klikaj nazwy części, aby je ukryć lub przywrócić. Strzałki zmieniają kolejność. Głębokość spisu ogranicza liczbę poziomów. W sekcji **Historia zmian** wybierz notatkę z tabelą Markdown o czterech kolumnach w kolejności wersja, data, autor, komentarz. Okładka pobiera wersję z ostatniego wiersza, chyba że podasz własną. Sprawdź profil i podgląd. Brakującą notatkę przywróć lub usuń ze struktury przed eksportem.

**Wstaw typowe wiersze** dodaje właściwości i nagłówki z notatek wybranego rodzaju umieszczonych w dokumencie. Usuń zbędne wiersze i oznacz jako opcjonalne te, które czasem są puste. Źródło body zawiera wszystkie sekcje. **Kopiuj szablony z…** dodaje brakujące rodzaje i zachowuje istniejące szablony. W podglądzie kliknij nagłówek w strukturze, aby przejść do strony, albo wybierz **Pełna szerokość**, aby ukryć strukturę.

Dokument, szablony i profile zapisują się automatycznie w bazie, razem trafiają do kopii zapasowej i synchronizacji w zgodnych wersjach wtyczek. W razie konfliktu zapisz własną kopię albo wczytaj nowszą wersję. Usunięcie dokumentu pozostawia notatki bez zmian.

### Notatki dokumentów · Eksperymentalne

Rozwiń tę sekcję i wybierz Importuj przy dokumencie z wersji 0.2 lub 0.3. Import zachowuje poziomy, szablony i profile. Odnośniki zmieniają się w identyfikatory, odsyłacze w pełne powtórzenia. Popraw zgłoszone błędy w oryginałach i spróbuj ponownie. Po imporcie ReportIt wyświetli listę oryginalnych notatek konfiguracyjnych. Nieużywane notatki możesz usunąć samodzielnie. Zachowaj współdzielone szablony.

## Release notes / Informacje o wydaniu

**0.12.0** In either preview choose Export → Word (.docx). Allow field updates when opening to refresh the contents and page numbers; in LibreOffice Writer choose Tools → Update → Update All. Diagrams are embedded as pictures. / W podglądzie wybierz Eksportuj → Word (.docx). Zezwól na aktualizację pól, aby odświeżyć spis treści i numery stron; w LibreOffice Writer wybierz Narzędzia → Aktualizuj → Aktualizuj wszystko.

In Outline → Notes, use the filter beside search to combine type, workspace, project and folder. Search long lists, remove a chip or clear all. Tasks, issues and custom types with content can join notes in the outline.

**0.11.0** In preview, use the ReportIt arrow to return, switch modes in the header, or choose Export beside Print. Show outline and Full width sit beside zoom. Ctrl+0 restores the default view. Folded diagrams keep connector labels together at the top of the second column. Quick report and Document Builder preserve adjacent note paragraphs in preview, PDF and Markdown. Use two trailing spaces or a backslash for a line break within a paragraph.

**0.11.0** · Export → Markdown (.md) in the preview saves the document as the chosen profile shows it: title, cover lines, linked contents, numbered chapters, chosen properties, Mermaid and code fences, tables, task lists and change history. With pictures it saves a .zip holding the .md and an assets folder. Notible's Markdown import opens the file; links in the contents work on GitHub. / Eksportuj → Markdown (.md) w podglądzie zapisuje dokument tak, jak pokazuje go wybrany profil: tytuł, dane okładki, spis treści z linkami, numerowane rozdziały, wybrane właściwości, bloki Mermaid i kodu, tabele, listy zadań i historię zmian. Z obrazami zapisuje plik .zip z dokumentem i folderem assets. Import Markdown w Notible otwiera ten plik, a linki spisu treści działają na GitHubie.

**0.10.1** · Tall diagrams scale to fit. Read split chains down the left column first. / Wysokie diagramy dopasowują się do strony. Podzielone łańcuchy czytaj od góry lewej kolumny. Preview zoom uses Ctrl and the wheel, + or −. Ctrl+0 fits width. Disable clickable PDF contents under Page layout or Cover & contents. / Powiększenie podglądu zmienisz przez Ctrl i kółko myszy, + lub −. Ctrl+0 dopasowuje szerokość. Linki spisu treści PDF wyłączysz w ustawieniach układu strony lub okładki. Documents ⋯ opens Rename, Duplicate and Delete. / Menu Dokumenty ⋯ pozwala zmienić nazwę, powielić lub usunąć dokument. Drag to a row’s centre to add its last child. At an edge, move left or right to choose the level and check the number before dropping. Hold near the outline boundary to scroll. The ⋯ menu keeps keyboard focus on the edited row. / Upuść na środku wiersza, aby dodać ostatnie dziecko. Przy krawędzi przesuń w lewo lub prawo i sprawdź numer. Przytrzymaj przy brzegu struktury, aby przewinąć. Po użyciu menu ⋯ fokus zostaje w edytowanym wierszu.

**0.10.0** · Notes beside the outline, searchable navigation, and profile rules as switches with match counts. / Notatki obok struktury, wyszukiwanie ustawień i reguły profili jako przełączniki z liczbą dopasowań.

**0.9.0** · Documents can print chosen note properties, and profiles can hide block types such as code, images or tables. Columns blocks print as two columns. / Dokumenty mogą drukować wybrane właściwości notatek, a profile ukrywać typy bloków, np. kod, obrazy czy tabele. Bloki kolumn drukują się w dwóch kolumnach.

**0.8.2** · Examples and imports leave notes unchanged. / Przykłady i import pozostawiają notatki bez zmian.

**0.8.1** · Warnings appear above the document preview so pages can fill the available width. / Ostrzeżenia pojawiają się nad podglądem dokumentu, dzięki czemu strony mogą zajmować całą dostępną szerokość.

**0.8.0** · Preview outline, template reuse, clearer profile warnings and support for structured tables. / Struktura w podglądzie, kopiowanie szablonów, czytelniejsze ostrzeżenia profili i obsługa tabel zapisanych jako węzły.

**0.7.0** · Document Builder v2 adds guided setup, a weather example and one-time import. Requires API 1.31. Back up the workspace before migration.

**0.7.0** · Kreator dokumentów v2 zawiera instrukcję, przykład pogodowy i jednorazowy import. Wymaga API 1.31. Przed migracją wykonaj kopię zapasową.
