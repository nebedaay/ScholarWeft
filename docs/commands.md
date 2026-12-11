# Commands

Open the command palette with `Cmd/Ctrl+P` and type "ScholarWeft". The names below are the command names; Obsidian shows them grouped under the plugin name.

## Citations and references

| Command | Scope | Notes |
|---|---|---|
| Show reference list | — | Open the reference sidebar |
| Open Zotero data explorer | — | Open the sidebar that lists your Zotero library and previews an item through the real render pipeline — see [Literature Notes](./literature-notes.md#previewing-your-output-the-zotero-data-explorer) |
| Insert bibliography at cursor | Current note | Insert the formatted reference list |
| Save bibliography snapshot for this note | Current note | Save the note's citations as a `.bib` file |
| Convert pandoc citations to linked citations (current note) | Current note | `[@key]` → `[[@key]]` |
| Convert pandoc citations to linked citations (vault) | Vault | For every note |
| Revert linked citations to pandoc-style citations (current note) | Current note | `[[@key]]` → `[@key]` |
| Revert linked citations to pandoc-style citations (vault) | Vault | For every note |

See [Citations](./citations.md) and [Linked Citations](./linked-citations.md).

> The two **vault-wide** conversion commands skip `docs`, `src` and `node_modules`, plus any folders you name under **Settings → Citation and reference searching and formatting → Folders excluded from vault-wide conversion**, so documentation and archived material are never rewritten.

## Literature notes

| Command | Scope | Notes |
|---|---|---|
| Add Literature Notes/Citations (search and filter) | — | Search and filter your whole library inside Obsidian, then create or refresh the selected literature notes, insert citations, or both — no Zotero window, no Better BibTeX. See [Literature Notes](./literature-notes.md#importing-and-updating) |
| Create literature notes for citations lacking notes (current note) | Current note | Create a note for every cited work in this note that has none |
| Create literature notes for citations lacking notes (vault) | Vault | The same, for every note in the vault |
| Update this literature note | Current note | Re-render the active note from its Zotero item — only the managed fields and annotations region change (needs a `zotero-key`) |
| Insert Zotero notes into literature notes (vault) | Vault | Copy a source's Zotero child notes into its literature note — see [Literature Notes](./literature-notes.md#bringing-your-zotero-notes-into-the-literature-note) |
| File literature notes into their library folders | Vault | Put each literature note in the subfolder named after its Zotero library (runs automatically on refresh too) — see [Literature Notes](./literature-notes.md#group-libraries-one-folder-each) |
| Review and update citekeys from Zotero | Vault | Rename literature notes whose citekey changed (matched by `zotero-key`) and update their citations, plus citations of items with no literature note, detected from the refreshed library (also offered automatically after a Zotero refresh) |
| List citekey discrepancies | Vault | Report-only: pending renames, notes whose new name is taken, and notes whose `zotero-key` is not in the loaded library (each linked) |
| Rebuild citation index | Vault | Re-scan the folders in the citation-index scope and rewrite the persisted index — see [Citations](./citations.md#citation-index-scope) |

**Update all literature notes** is a button on the **Literature note import** settings page rather than a command. It re-renders every note that has a `zotero-key`.

See [Literature Notes](./literature-notes.md).

## Author notes

| Command | Scope | Notes |
|---|---|---|
| Create author note | — | Pick a creator from the library and create or open their author page |
| Merge existing author notes into the Authors folder | Vault | Move notes whose filenames exactly match an imported creator display name — two or more words, or one word with `up: "[[Authors]]"` — into the Authors folder and apply the author template |
| Generate work overview | Literature note | Optional LLM-written `# Overview (AI generated)` section; enable it on the AI overviews settings page |
| Generate author overview | Author note | Optional LLM-written `# Overview (AI generated)` section; enable it on the AI overviews settings page |
| Link author name as a variant | Author note | Add this note's name to a main author's `variants`, rewrite creator links to `[[Main\|Variant]]`, and move this note to the trash |

See [Author Notes](./author-notes.md).

## Document import and export (desktop only)

| Command | Notes |
|---|---|
| Import a Word or ODT document with Zotero citations | Opens the import dialogue — see [Document Import and Export](./import-export.md) |
| Compile / Export Document (DOCX, ODT, PDF, LaTeX) | Opens the export dialogue |

These call external tools; see [Dependencies](./dependencies.md) for what each requires.
