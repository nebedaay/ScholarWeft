ScholarWeft 0.6.0 makes startup fast by moving vault-wide work into the background, and adds a configurable scope for the citation index.

### Startup

Obsidian no longer waits for ScholarWeft. On launch the plugin loads only the small saved citation-render cache it needs to draw citations in the note you have open, then finishes; the Zotero library is read from its saved copy a few seconds later, and the live Zotero check is labelled separately. The previous build reacted to the thousands of `create` events Obsidian emits while loading a large vault, re-reading big notes and attachments and delaying startup by up to a minute. Vault event handlers now do nothing during startup, and the same guard applies when the plugin is enabled or reloaded mid-session.

### Loading messages

The notice now distinguishes loading the saved library from disk ("loading your saved Zotero library…") from refreshing it live from Zotero ("Refreshing from Zotero…").

### Citation index

Which folders ScholarWeft scans for citations is now a setting. **Folders to index for citations** and **Folders excluded from the citation index** accept comma-separated glob patterns (`*` matches within one folder name, `**` matches across folders); leaving the include list empty means the whole vault. A **Rebuild citation index** command is available. The index is reconciled weekly and on demand rather than at startup, and changing either setting rebuilds it in the background.

### Citekey filenames

A citekey note is recognised strictly as `@citekey.md` — one token, no spaces — so derived files such as `@key - transcription - vol. 3.md` are never treated as literature notes. This also stops the click-to-import path from reading those large files.

### Rendering

A note with no citations no longer waits for the library before drawing. Cited notes render from their saved citation cache immediately; if the library has not loaded yet they render unresolved and refresh when it does. A background library load no longer blanks an already-rendered note. The reference panel opens at startup but renders its contents once loading finishes.

### Live preview

Reference lists written one entry per line now render in live preview. CodeMirror refuses a replace decoration that spans a line break, so the merged reference run is split into per-line widgets instead of failing the whole decoration pass.

### Validation

All 1,185 tests pass, the type check is clean, and lint reports 0 errors.
