import {
  App,
  FuzzySuggestModal,
  Notice,
  Platform,
  PluginSettingTab,
  Setting,
  TFile,
  TFolder,
  TextComponent,
} from 'obsidian';

import { t } from './lang/helpers';

/**
 * Obsidian internals this tab reaches for — absent from the public typings, so
 * declared here rather than reached through `as any`.
 */
type AppInternals = {
  plugins?: {
    manifests?: Record<string, unknown>;
    plugins?: Record<string, unknown>;
  };
  setting?: {
    open?(): void;
    openTabById?(id: string): void;
  };
};
import { findPandoc } from './bib/pandoc';
import { getBibPath } from './bib/helpers';
import {
  SW_MARKDOWN_FOLDER,
  installTemplaterTemplatesWithNotice,
  uninstallTemplaterTemplates,
} from './templaterTemplates';
import ReferenceList from './main';
import ReactDOM from 'react-dom';
import React from 'react';
import { SettingItem } from './settings/SettingItem';
import { SearchSelect } from './settings/SearchSelect';
import { searchCSL, searchCSLLangs } from './settings/select.helpers';
import { FolderSuggest } from './settings/FolderSuggest';
import { BibFileSuggest } from './settings/BibFileSuggest';
import { NoteTemplateSuggest } from './settings/NoteTemplateSuggest';
import { cslListRaw } from './bib/cslList';
import { langListRaw } from './bib/cslLangList';
import { ZoteroPullSetting } from './settings/ZoteroPullSetting';
import { ZoteroStylePicker } from './settings/ZoteroStylePicker';
import {
  renderDependencyNote,
  DEPENDENCIES,
  BBT_CITEKEY_FORMULA,
} from './dependencies';
import { probeTools, invalidateToolProbe } from './tools';
import type { DepKey } from './dependencies';
import { openDocs } from './docs';
import { copyDefaultTemplateToVault } from './noteImport';
import {
  copyAuthorTemplateToVault,
  mergeAuthorNotesWithNotice,
  type AuthorSectionPlacement,
} from './authorNotes';
import { DEFAULT_AUTHOR_OVERVIEW_PROMPT } from './authorOverview';
import { DEFAULT_WORK_OVERVIEW_PROMPT } from './workOverview';
import {
  applyYamlFormatting,
  DEFAULT_YAML_TITLE_BACKGROUND,
  DEFAULT_YAML_TITLE_COLOR,
  DEFAULT_YAML_TITLE_SIZE,
} from './yamlFormatting';
import { DEFAULT_LITERATURE_NOTE_FOLDER } from './template/lit-folder';
import type { MissingLinkedNoteAction } from './template/missing-notes';

export const DEFAULT_SETTINGS: ReferenceListSettings = {
  pathToPandoc: '',
  bibliographyPaths: [],
  tooltipDelay: 400,
  /** Most users want Zotero, so it is ON by default with "My Library"
   *  pre-selected. The native API (Zotero 7/8) is the documented default and
   *  needs no Better BibTeX. If Zotero isn't reachable the settings page shows
   *  a notice explaining Zotero's "Allow other applications … to connect to
   *  Zotero" option, and users who prefer a .bib file can just switch Zotero
   *  off. */
  pullFromZotero: true,
  useNativeZoteroAPI: true,
  zoteroPort: '23119',
  zoteroGroups: [{ id: 1, name: 'My Library' }],
  renderCitations: true,
  renderCitationsReadingMode: true,
  renderLinkCitations: true,
  formatLinkAliases: true,
  showCitationDecorations: true,
  mobileClickAction: 'show',
  enableCiteKeyCompletion: true,
  citeSearchMinChars: 0,
  prioritizeCiteKeyCompletion: true,
  showCitekeyTooltips: true,
  /** Folders scanned for citations (glob patterns, comma-separated). Empty =
   *  every folder. */
  citationIndexInclude: '',
  /** Folders never scanned for citations. Applied after the include list. */
  citationIndexExclude: '',
  /** When true (default), notes render with the bundled template in the plugin
   *  folder. When off, `noteTemplatePath` selects a vault file instead. */
  useDefaultNoteTemplate: true,
  /** Vault-relative path to the user's literature-note template (used when
   *  `useDefaultNoteTemplate` is off). Blank falls back to the bundled copy. */
  noteTemplatePath: '',
  /** Heading level a child note's top heading is shifted to when inlined (default 3). */
  ownNoteNotesHeadingLevel: 3,
  /** Vault folder excerpt images are copied into (vault-root relative). */
  ownNoteImageFolder: 'Attachments',
  /** Open the note when exactly ONE literature note is imported (default on). */
  openImportedNote: true,
  /** Import a literature note when an unresolved [[@citekey]] link is clicked. */
  importLitNoteOnLinkClick: true,
  /** How missing literature notes for linked citations are filled in:
   *  `all` / `onInsert` / `never` (default). */
  missingLinkedNoteAction: 'never',
  /** Whether keyed notes found outside the import folder are moved into it on
   *  update. Opt-in (default off). */
  moveKeyedNotesToImportFolder: false,
  /** Set after the one-time automatic review of keyed notes, so it does not
   *  nag on every startup. */
  keyedNotesReviewed: false,
  /** How to treat a literature note ScholarWeft does not manage (another
   *  plugin's, or imported without an identity property). */
  ownNoteZotLitHandling: 'ask',
  /** How to treat a note found under a filename other than `@citekey`. */
  foreignNoteHandling: 'ask',
  /** How to treat an existing `@citekey.md` that has no `sw-zotero-id`. */
  adoptExistingNote: 'ask',
  // autoUpdateNotes is intentionally NOT set: undefined means "not yet chosen",
  // so the user is asked before any note is modified.
  /** Where ScholarWeft creates its own literature notes (vault-relative). Used
   *  by the own-template import path, whose settings show this field; when
   *  ZotLit is the chosen path, ZotLit's own folder applies instead. */
  literatureNoteFolder: DEFAULT_LITERATURE_NOTE_FOLDER,
  /** "Format YAML properties" addon: makes title/up/related stand out. */
  yamlFormattingEnabled: false,
  /** `--title-background` for the YAML-formatting snippet. */
  yamlTitleBackground: DEFAULT_YAML_TITLE_BACKGROUND,
  yamlTitleColor: DEFAULT_YAML_TITLE_COLOR,
  /** `--title-size` (rem) for the YAML-formatting snippet. */
  yamlTitleSize: DEFAULT_YAML_TITLE_SIZE,
  autoCreateAuthorNotes: true,
  authorNoteFolder: '',
  authorNoteFolderMigrated: false,
  authorPublicationsPlacement: 'after-overview',
  authorSectionOrderMigrated: false,
  authorOverviewEnabled: false,
  llmBaseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai',
  llmApiKey: '',
  llmModel: 'gemini-3.1-flash-lite',
  authorOverviewPrompt: DEFAULT_AUTHOR_OVERVIEW_PROMPT,
  workOverviewEnabled: false,
  workOverviewPrompt: DEFAULT_WORK_OVERVIEW_PROMPT,
  useDefaultAuthorTemplate: true,
  authorTemplatePath: '',
  /** Show per-entry PDF-open icons in the bibliography + tooltip link
   *  fallback. Off by default: opening in Zotero already reveals all
   *  attachments, and the lookup costs per-citekey network time. */
  showPdfLinks: false,
  /** Python 3 interpreter for the Document Compiler commands (blank = auto). */
  pathToPython: '',
  /** Vault-relative (or absolute) directory of user .docx export templates. */
  exportTemplatesDir: '',
  /** Default output folder for compiled/exported documents (blank = source folder). */
  defaultOutputDir: '',
  defaultAuthor: '',
  useAccountNameAsAuthor: false,
  /** Default document language for exports (BCP-47, e.g. "en-US"). Used when
   *  the note has no `lang` property; sets the LaTeX/babel main language (so
   *  justified text hyphenates) and the document language for DOCX/ODT. */
  exportLanguage: 'en-US',
  styleMappings: [],
  styleMappingsEnabled: true,
  zoteroDataDir: '',
  /** Conflicting reference-list plugin ids the user chose to keep ("Keep both
   *  and don't ask again"). Only that explicit choice silences the prompt. */
  conflictKeepPlugins: [],
  /** Setup the installer deferred to run inside Obsidian on next launch
   *  ("zotlit" / "templater"). Cleared once handled. */
  pendingSetup: [],
};

export interface ZoteroGroup {
  id: number;
  name: string;
  lastUpdate?: number;
  /** Library version used for incremental sync with the native Zotero API. */
  libraryVersion?: number;
}

/**
 * A single callout-type → word-processor style mapping.
 * The `styleName` is the human-readable name as it appears in the template
 * (e.g. "Arabic poetry"); the export pipeline converts it to the
 * format-specific form automatically (ODT: "Arabic_20_poetry", DOCX: as-is).
 */
export interface StyleMapping {
  /** Stable UUID used for per-file enable/disable tracking. */
  id: string;
  /** Whether this mapping is on by default (can be overridden per-export). */
  enabled: boolean;
  /** Callout type or CSS class name, e.g. "arabic-poetry". */
  source: string;
  /** Human-readable style name as defined in the template, e.g. "Arabic poetry". */
  styleName: string;
}

export interface ReferenceListSettings {
  pathToPandoc?: string;
  /** @deprecated migrated to bibliographyPaths on first load */
  pathToBibliography?: string;
  bibliographyPaths: string[];

  cslStyleURL?: string;
  cslStylePath?: string;
  cslLang?: string;
  /**
   * Zotero (or Jurism) data folder. Blank = auto-detect (`~/Zotero`). Used to
   * resolve a bare style name in a note's `csl:` / `citation-style:`
   * frontmatter and to list installed styles in the export dialog.
   */
  zoteroDataDir?: string;
  conflictKeepPlugins?: string[];
  /** Setup the installer deferred to run inside Obsidian on next launch. */
  pendingSetup?: string[];

  hideLinks?: boolean;
  showCitekeyTooltips?: boolean;
  showCitationDecorations?: boolean;
  tooltipDelay: number;
  enableCiteKeyCompletion?: boolean;
  /** How many characters must follow `@`/`@@` before the search popup opens.
   *  0 (default) opens it immediately with the most recent references; 1 or 2
   *  wait for that many characters. Shown only when reference search is on. */
  citeSearchMinChars?: number;
  /** Allow SPACES inside a bare `@` search (`@bourdieu dist`). Default true;
   *  when off, a space ends the query so prose can follow the citation. */
  citeSearchAllowSpaces?: boolean;
  prioritizeCiteKeyCompletion?: boolean;
  renderCitations?: boolean;
  renderCitationsReadingMode?: boolean;
  renderLinkCitations?: boolean;
  renderCitationsAsLinks?: boolean;
  /**
   * Extra vault folders the whole-vault convert commands must NOT rewrite
   * (comma-separated, vault-root relative). Added to the built-in skips
   * (`docs`, `src`, `node_modules`).
   */
  convertExcludeFolders?: string;
  /**
   * Glob patterns (comma-separated, vault-relative) naming the folders whose
   * notes are scanned for citations. Empty = every folder. `*` matches within
   * one path segment, `**` across segments. `_7 Sources` matches that folder
   * and everything under it.
   */
  citationIndexInclude?: string;
  /**
   * Glob patterns (comma-separated) naming folders that are never scanned for
   * citations. Applied after the include list, so it always wins.
   */
  citationIndexExclude?: string;
  /**
   * When true, aliased citation wikilinks of the form [[@key|alias]] are
   * parsed as Pandoc citations. The alias text becomes the citation
   * expression; the `@` placeholder inside it expands to the link's own
   * citekey (e.g. [[@smith1992|see also @, 6]] → [see also @smith1992, 6]).
   * Aliases without any citekey (e.g. [[@key|Just a label]]) are left
   * untouched. Controlled together with renderLinkCitations by the single
   * "Process linked citations" toggle. Both default to true.
   */
  formatLinkAliases?: boolean;

  /** Where ScholarWeft creates its own literature notes (vault-relative; blank
   *  means the vault root). Shown under "Import literature notes with
   *  ScholarWeft". */
  literatureNoteFolder?: string;
  /** Show per-entry PDF-open icons in the bibliography + tooltip link
   *  fallback. Off by default (opening in Zotero shows all attachments; the
   *  PDF lookup costs per-citekey network time). */
  showPdfLinks?: boolean;
  /** Python 3 interpreter path for the Document Compiler commands (blank = auto). */
  pathToPython?: string;
  /** Vault-relative (or absolute) directory of user .docx export templates. */
  exportTemplatesDir?: string;
  /** Default output folder for compiled/exported documents (blank = source folder). */
  defaultOutputDir?: string;
  /** Default document language for exports (BCP-47, e.g. "en-US"), used when
   *  the note has no `lang` property. */
  exportLanguage?: string;
  /** Last export format chosen in the export modal — remembered across opens. */
  lastExportFormat?: 'md' | 'docx' | 'odt' | 'latex' | 'pdf';
  /** Last export template chosen, by stem (e.g. "book") — remembered. */
  lastTemplate?: string;
  /** Last output directory chosen in the export modal. */
  lastOutputDir?: string;
  /** Per-note export history: which template and folder each note last used, so
   *  a re-export lands in the same place. Keyed by note path. */
  fileExportHistory?: Record<
    string,
    { template?: string; outputDir?: string; format?: string }
  >;
  /**
   * Remembered state for the "Add Literature Notes/Citations" dialog: the last
   * search, its ordering, and the add target. Opaque to the settings UI — the
   * dialog owns the shape. Kept in the plugin data file (`data.json`) rather
   * than `localStorage`, which the directory discourages.
   */
  addNotesLastSearch?: Record<string, unknown>;
  /** Directory the "Import a Word/ODT document" file picker last opened. */
  importLastDir?: string;
  /** Last output folder chosen in the "Import a Word/ODT document" dialog. */
  importLastOutputDir?: string;
  /** Per-source-file import destination, so re-importing an updated document
   *  updates the same note instead of guessing again. */
  importHistory?: Record<string, { folder: string; filename: string }>;
  /** Default author name used when the note has no `author:` frontmatter property. */
  defaultAuthor?: string;
  /** When true, fall back to the Obsidian account display name if defaultAuthor is also empty. */
  useAccountNameAsAuthor?: boolean;
  /**
   * When true (default), literature notes render with the bundled template in
   * the plugin folder. Turn it off to render with `noteTemplatePath`, a file in
   * the vault the user can edit.
   */
  useDefaultNoteTemplate?: boolean;
  /** Vault-relative path to the user's literature-note template. */
  noteTemplatePath?: string;
  /** Heading level a child note's top heading is shifted to when inlined (default 3). */
  ownNoteNotesHeadingLevel?: number;
  /**
   * Vault folder that annotation excerpt images are copied into (vault-root
   * relative). Default `Attachments`. They are linked as `![[…]]` because
   * Obsidian cannot render Zotero's `file://` cache paths.
   */
  ownNoteImageFolder?: string;
  /**
   * Open the freshly created note when exactly ONE literature note is imported.
   * Default on; turn off to import quietly.
   */
  openImportedNote?: boolean;
  /**
   * How missing literature notes for linked citations are filled in:
   * `all` (ensure them whenever the plugin sees a linked citation),
   * `onInsert` (only when a linked citation is inserted in the editor), or
   * `never` (default). The legacy boolean `addNoteForLinkedCitations` is
   * migrated to `onInsert` on load.
   */
  missingLinkedNoteAction?: MissingLinkedNoteAction;
  /** Import a literature note when an unresolved [[@citekey]] link is clicked. */
  importLitNoteOnLinkClick?: boolean;
  /** @deprecated superseded by `missingLinkedNoteAction`. */
  addNoteForLinkedCitations?: boolean;
  /**
   * When true, a keyed literature note found outside the configured import
   * folder is moved into it when it is next updated. Opt-in (default off).
   */
  moveKeyedNotesToImportFolder?: boolean;
  /** Set after the one-time automatic review of keyed notes. */
  keyedNotesReviewed?: boolean;
  /**
   * How to treat a literature note that ScholarWeft does not manage when our
   * own template renders it: `ask` (prompt, default), `convert` (adopt — replace
   * the other plugin's managed region with ours, or take over a note that has no
   * identity property), or `leave` (never touch it).
   */
  ownNoteZotLitHandling?: 'ask' | 'convert' | 'leave';
  /**
   * How to treat a note found under a filename other than `@citekey` when the
   * item's note is otherwise identified by its `sw-zotero-id`: `ask` (prompt),
   * or the remembered answer (`convert` / `convertIfEmpty` / `new`), applied
   * silently.
   */
  foreignNoteHandling?: 'ask' | 'convert' | 'convertIfEmpty' | 'new';
  /**
   * How to treat a note already sitting at the conventional `@citekey.md` but
   * carrying no `sw-zotero-id`: `ask`, or the remembered answer (`adopt` /
   * `new`), applied silently.
   */
  adoptExistingNote?: 'ask' | 'adopt' | 'new';
  /** Automatically re-render a literature note when its Zotero item changes
   *  (metadata, or annotations/attachments). `undefined` = not yet chosen (the
   *  user is asked before anything is modified); `true`/`false` = chosen. */
  autoUpdateNotes?: boolean;
  /** One-time group-note move offer. */
  groupNoteMoveOffered?: boolean;
  /** Apply Zotero CITIKEY changes (renames) to notes automatically.
   *  `undefined` = not yet chosen (asked on the first detected change);
   *  `true`/`false` = chosen. */
  autoUpdateCitekeys?: boolean;
  /** Re-render notes when the note TEMPLATE changes.
   *  `undefined` = not yet chosen (asked on the first detected change). */
  autoUpdateTemplate?: boolean;
  /**
   * When true, a newly created literature note gets the item's Zotero child
   * notes inserted automatically (into its managed "## Notes" section), so it
   * isn't a separate step the user has to know about. Applies both when
   * ScholarWeft creates the note and when ZotLit does (e.g. an export from the
   * Zotero–ZotLit companion), where ScholarWeft detects the new note.
   *
   * Only affects notes carrying the managed marker, and inserts are idempotent
   * (already-inserted keys are skipped).
   */
  /** Action to take when a citation is tapped on mobile (no hover available). */
  mobileClickAction?: 'show' | 'copy' | 'link';
  pullFromZotero?: boolean;
  zoteroPort?: string;
  zoteroGroups: ZoteroGroup[];
  /**
   * When true, use the standard Zotero local REST API (Zotero 7/8 native
   * citationKey field) instead of the Better BibTeX JSON-RPC endpoint.
   * Better BibTeX does not need to be installed when this is enabled.
   */
  useNativeZoteroAPI?: boolean;
  /**
   * Set to true after the reference panel has been auto-opened for the first
   * time. Prevents the panel from re-opening on every subsequent desktop
   * restart if the user closes it.
   */
  panelAutoOpened?: boolean;
  /** Color for the underline under unlinked [@pandoc] citations (source view). */
  decorationColorUnlinked?: string;
  /** Color for the underline under [[@key]] citations that have a lit note. */
  decorationColorLinked?: string;
  /** Color for the underline under [[@key]] citations without a lit note yet. */
  decorationColorUnimported?: string;

  /** User-defined callout-type → word-processor style mappings. */
  styleMappings?: StyleMapping[];
  /** Master switch: when false, no mappings are applied on export. */
  styleMappingsEnabled?: boolean;
  /** "Format YAML properties" addon: on/off. */
  yamlFormattingEnabled?: boolean;
  /** CSS colour for the YAML-formatting addon's `--title-background`. */
  yamlTitleBackground?: string;
  /** CSS colour for the YAML-formatting addon's title text. */
  yamlTitleColor?: string;
  /** Font size (rem) for the YAML-formatting addon's `--title-size`. */
  yamlTitleSize?: number;

  /** Create an author note when an unresolved creator link is clicked.
   *  Default true; the page is filled from the author template. */
  autoCreateAuthorNotes?: boolean;
  /** Vault folder author notes are created in / moved to. Blank = the
   *  literature notes folder + `Authors`. */
  authorNoteFolder?: string;
  /** One-time migration from the old literal `Authors` default. */
  authorNoteFolderMigrated?: boolean;
  /** Where a newly inserted Publications region is placed. */
  authorPublicationsPlacement?: AuthorSectionPlacement;
  /** Internal one-time migration marker for existing section order. */
  authorSectionOrderMigrated?: boolean;
  /** Enable the optional LLM author-overview command. */
  authorOverviewEnabled?: boolean;
  /** OpenAI-compatible API base URL. */
  llmBaseUrl?: string;
  /** API key for the auto-overview LLM (stored in plugin settings). */
  llmApiKey?: string;
  /** Model id, e.g. gemini-3.1-flash-lite. */
  llmModel?: string;
  /** Default instructions for the generated author overview. */
  authorOverviewPrompt?: string;
  /** Enable the optional LLM work-overview command. */
  workOverviewEnabled?: boolean;
  /** Default instructions for the generated work overview. */
  workOverviewPrompt?: string;
  /** Render author notes with the bundled template (default true). */
  useDefaultAuthorTemplate?: boolean;
  /** Vault-relative custom author template, used when the above is false. */
  authorTemplatePath?: string;
}

const BIB_EXTENSIONS = new Set(['bib', 'json', 'yaml', 'yml']);

type SettingsPage =
  | 'home'
  | 'bibliography'
  | 'citations'
  | 'literature-notes'
  | 'author-notes'
  | 'ai-overviews'
  | 'documents'
  | 'addons';

const PAGE_TITLES: Record<Exclude<SettingsPage, 'home'>, string> = {
  bibliography: 'Bibliography',
  citations: 'Citation and reference searching and formatting',
  'literature-notes': 'Literature note import',
  'author-notes': 'Author notes',
  'ai-overviews': 'AI overviews',
  documents: 'Document import/export and compilation',
  addons: 'Addons for displaying and linking notes',
};

/**
 * Mobile vault file picker — opens a fuzzy-search modal over all vault files
 * with bibliography-compatible extensions. Calls `onChoose` with the selected
 * vault-relative path. Used as the browse-button action on mobile where the
 * OS file picker can't return a stable file-system path.
 */
class BibFilePickerModal extends FuzzySuggestModal<TFile> {
  constructor(app: App, private onChoose: (path: string) => void) {
    super(app);
    this.setPlaceholder(t('Search…'));
  }

  getItems(): TFile[] {
    return this.app.vault
      .getFiles()
      .filter((f) => BIB_EXTENSIONS.has(f.extension))
      .sort((a, b) => a.path.localeCompare(b.path));
  }

  getItemText(file: TFile): string {
    return file.path;
  }

  onChooseItem(file: TFile): void {
    this.onChoose(file.path);
  }
}

/**
 * Vault file picker for a custom literature-note template. Lists Markdown
 * files (`.eta.md` templates included) and returns the chosen vault path.
 */
class NoteTemplatePickerModal extends FuzzySuggestModal<TFile> {
  constructor(app: App, private onChoose: (path: string) => void) {
    super(app);
    this.setPlaceholder(t('Search note templates…'));
  }

  getItems(): TFile[] {
    return this.app.vault
      .getFiles()
      .filter((f) => f.extension === 'md')
      .sort((a, b) => a.path.localeCompare(b.path));
  }

  getItemText(file: TFile): string {
    return file.path;
  }

  onChooseItem(file: TFile): void {
    this.onChoose(file.path);
  }
}

/** Vault folder picker, used by the "copy the default template" button. */
class VaultFolderPickerModal extends FuzzySuggestModal<TFolder> {
  constructor(app: App, private onChoose: (folder: string) => void) {
    super(app);
    this.setPlaceholder(t('Choose a folder…'));
  }

  getItems(): TFolder[] {
    return this.app.vault
      .getAllLoadedFiles()
      .filter((f): f is TFolder => f instanceof TFolder)
      .sort((a, b) => a.path.localeCompare(b.path));
  }

  getItemText(folder: TFolder): string {
    return folder.path || '/';
  }

  onChooseItem(folder: TFolder): void {
    this.onChoose(folder.path);
  }
}

export class ReferenceListSettingsTab extends PluginSettingTab {
  plugin: ReferenceList;
  private page: SettingsPage = 'home';

  constructor(plugin: ReferenceList) {
    super(plugin.app, plugin);
    this.plugin = plugin;
  }

  display(): void {
    const { containerEl } = this;
    containerEl.empty();
    containerEl.addClass('sw-settings-tab');

    if (this.page === 'home') {
      this.renderHome(containerEl);
      return;
    }
    this.renderPageHeader(containerEl);
    switch (this.page) {
      case 'bibliography':
        this.renderBibliography(containerEl);
        break;
      case 'citations':
        this.renderCitations(containerEl);
        break;
      case 'literature-notes':
        this.renderLiteratureNotes(containerEl);
        break;
      case 'author-notes':
        this.renderAuthorNotes(containerEl);
        break;
      case 'ai-overviews':
        this.renderAiOverviews(containerEl);
        break;
      case 'documents':
        this.renderDocuments(containerEl);
        break;
      case 'addons':
        this.renderAddons(containerEl);
        break;
    }
  }

  private goto(page: SettingsPage): void {
    this.page = page;
    this.display();
  }

  // ── Navigation ────────────────────────────────────────────────────────────

  private renderHome(containerEl: HTMLElement): void {
    new Setting(containerEl).setName(t('ScholarWeft')).setHeading();

    const items: { page: SettingsPage; name: string; desc: string }[] = [
      {
        page: 'bibliography',
        name: t('Bibliography'),
        desc: t('Identify where your bibliographic sources come from (Zotero, BibTeX / CSL files).'),
      },
      {
        page: 'citations',
        name: t('Citation and reference searching and formatting'),
        desc: t('How citations are found and rendered inside Obsidian.'),
      },
      {
        page: 'literature-notes',
        name: t('Literature note import'),
        desc: t('How literature notes are imported from Zotero and where to keep them.'),
      },
      {
        page: 'author-notes',
        name: t('Author notes'),
        desc: t(
          'Create an author page by clicking an unresolved creator link, with a template, folder and variants.'
        ),
      },
      {
        page: 'ai-overviews',
        name: t('AI overviews'),
        desc: t('Optional OpenAI-compatible LLM settings and prompts for author and work overviews.'),
      },
      {
        page: 'documents',
        name: t('Document import/export and compilation'),
        desc: t('How to compile and export your documents as DOCX / ODT / PDF.'),
      },
      {
        page: 'addons',
        name: t('Addons for displaying and linking notes'),
        desc: t('Optional add-ons: the basic note template for new notes, and YAML property formatting.'),
      },
    ];

    for (const item of items) {
      const card = containerEl.createDiv({ cls: 'sw-settings-card' });
      card.createDiv({ cls: 'sw-settings-card-title', text: item.name });
      card.createDiv({ cls: 'sw-settings-card-desc', text: item.desc });
      card.addEventListener('click', () => this.goto(item.page));
    }

    const docsCard = containerEl.createDiv({ cls: 'sw-settings-card' });
    docsCard.createDiv({ cls: 'sw-settings-card-title', text: t('Documentation') });
    docsCard.createDiv({
      cls: 'sw-settings-card-desc',
      text: t('Read the guides (setup, dependencies, citations, export, …) in the app.'),
    });
    docsCard.addEventListener('click', () => openDocs(this.app, 'README.md'));
  }

  private renderPageHeader(containerEl: HTMLElement): void {
    const nav = containerEl.createDiv({ cls: 'sw-settings-nav' });
    const back = nav.createEl('a', { text: `← ${t('Settings')}`, cls: 'sw-settings-back' });
    back.addEventListener('click', (e) => {
      e.preventDefault();
      this.goto('home');
    });
    new Setting(containerEl)
      .setName(t(PAGE_TITLES[this.page as Exclude<SettingsPage, 'home'>]))
      .setHeading();
  }

  /** Live "not found" indicator for the Documents page (compiler/exporter). */
  private async renderToolStatus(el: HTMLElement): Promise<void> {
    const probe = await probeTools(this.plugin);
    el.empty();
    const missing: DepKey[] = [];
    if (!probe.python) missing.push('python');
    if (!probe.pandoc) missing.push('pandoc');
    if (!probe.soffice) missing.push('libreoffice');
    if (!probe.latex) missing.push('latex');
    if (missing.length === 0) return;
    renderDependencyNote(
      this.app,
      el,
      missing,
      t('Not found on this computer — document export/import options that need these are disabled until they are installed:')
    );
  }

  /** Live "Zotero not running" indicator for the Bibliography page. */
  private async renderZoteroStatus(el: HTMLElement): Promise<void> {
    const probe = await probeTools(this.plugin);
    el.empty();
    if (probe.zotero) return;
    renderDependencyNote(
      this.app,
      el,
      ['zotero'],
      t('Zotero is not running (or not installed). Bibliography files still work; live citations and citekey lookup need Zotero.')
    );
  }

  // ── Bibliography ────────────────────────────────────────────────────────────

  private renderBibliography(containerEl: HTMLElement): void {
    renderDependencyNote(
      this.app,
      containerEl,
      ['zotero'],
      t('Reading a bibliography file needs nothing installed. Connect Zotero to resolve and insert live citations.')
    );
    const zoteroStatusEl = containerEl.createDiv({ cls: 'sw-tool-status' });
    void this.renderZoteroStatus(zoteroStatusEl);

    new Setting(containerEl)
      .setName(t('Bibliography files'))
      .setDesc(
        t(
          'One or more bibliography files (.bib, .json, or .yaml). Vault-relative paths work on all platforms; absolute paths work on desktop only. All files are merged — Zotero wins on conflict. Can be overridden per-note via the "bibliography" frontmatter key.'
        )
      )
      .addButton((btn) => {
        btn.setButtonText(t('Add file')).onClick(() => {
          this.plugin.settings.bibliographyPaths.push('');
          void this.plugin.saveSettings();
          this.display();
        });
      });

    this.plugin.settings.bibliographyPaths.forEach((bibPath, index) => {
      const setting = new Setting(containerEl);
      setting.setClass('sw-bib-path-entry');

      let inputEl: HTMLInputElement;

      setting.addText((text) => {
        inputEl = text.inputEl;
        text
          .setPlaceholder('references.bib')
          .setValue(bibPath)
          .onChange((value) => {
            this.plugin.settings.bibliographyPaths[index] = value;
            void this.plugin.saveSettings(() => {
        void this.plugin.bibManager.reinit(true);
      });
          });

        new BibFileSuggest(this.app, text.inputEl);

        text.inputEl.addEventListener('blur', () => {
          void (async () => {
            const raw = text.inputEl.value.trim();
          if (!raw) return;
          try {
            const resolved = await getBibPath(raw);
            if (resolved !== raw) {
              text.setValue(resolved);
              this.plugin.settings.bibliographyPaths[index] = resolved;
              void this.plugin.saveSettings();
            }
            } catch {
              // Path unresolvable — leave as-is.
            }
          })();
        });
      });

      setting.addExtraButton((btn) => {
        btn.setIcon('folder-open').setTooltip(t('Browse…'));
        btn.onClick(() => {
          if (Platform.isDesktop) {
            const fileInput = createEl('input');
            fileInput.type = 'file';
            fileInput.accept = '.bib,.json,.yaml,.yml';
            fileInput.onchange = async () => {
              const file = fileInput.files?.[0];
              const fsPath: string | undefined = (file as File & { path?: string }).path;
              if (!fsPath) return;
              let resolved = fsPath;
              try { resolved = await getBibPath(fsPath); } catch { /* keep absolute */ }
              inputEl.value = resolved;
              inputEl.dispatchEvent(new Event('input'));
              this.plugin.settings.bibliographyPaths[index] = resolved;
              void this.plugin.saveSettings(() => {
        void this.plugin.bibManager.reinit(true);
      });
            };
            fileInput.click();
          } else {
            new BibFilePickerModal(this.app, (path) => {
              inputEl.value = path;
              inputEl.dispatchEvent(new Event('input'));
              this.plugin.settings.bibliographyPaths[index] = path;
              void this.plugin.saveSettings(() => {
        void this.plugin.bibManager.reinit(true);
      });
            }).open();
          }
        });
      });

      setting.addExtraButton((btn) => {
        btn.setIcon('trash').setTooltip(t('Remove'));
        btn.onClick(() => {
          this.plugin.settings.bibliographyPaths.splice(index, 1);
          void this.plugin.saveSettings(() => {
        void this.plugin.bibManager.reinit(true);
      });
          this.display();
        });
      });
    });

    ReactDOM.render(
      <ZoteroPullSetting plugin={this.plugin} />,
      containerEl.createDiv('setting-item sw-setting-item-wrapper')
    );

    if (Platform.isDesktop) {
      new Setting(containerEl)
        .setName(t('Zotero data folder'))
        .setDesc(
          t(
            'Folder where Zotero keeps installed styles (its data directory, or the "styles" folder itself). Leave blank to auto-detect (~/Zotero). Used to resolve a bare style name in a note\'s "csl" frontmatter and to list styles for export.'
          )
        )
        .addText((text) =>
          text
            .setPlaceholder('~/Zotero')
            .setValue(this.plugin.settings.zoteroDataDir ?? '')
            .onChange((value) => {
              this.plugin.settings.zoteroDataDir = value.trim();
              void this.plugin.saveSettings(() => {
                void this.plugin.bibManager.reinit(false);
              });
            })
        );
    }
  }

  // ── Citation and reference searching and formatting ─────────────────────────

  private renderCitations(containerEl: HTMLElement): void {
    renderDependencyNote(
      this.app,
      containerEl,
      [],
      t('These settings control how citations are found and rendered inside Obsidian. They need no external tools.')
    );

    // Searching comes first: you find a reference before you see it rendered.
    const searchEnabled = !!this.plugin.settings.enableCiteKeyCompletion;
    new Setting(containerEl)
      .setName(t('Trigger reference search with [@ or [[@'))
      .setDesc(
        t(
          '@ searches citekeys, authors, and titles. @@ searches all of the above plus abstract, publication, publisher, and containing book title.'
        )
      )
      .addToggle((text) =>
        text
          .setValue(searchEnabled)
          .onChange((value) => {
            this.plugin.settings.enableCiteKeyCompletion = value;
            void this.plugin.saveSettings();
            // Re-render so the dependent minimum-characters option appears or
            // disappears with the toggle.
            this.display();
          })
      );

    // Only meaningful while search is on, so it is hidden with it.
    if (searchEnabled) {
      new Setting(containerEl)
        .setName(t('Characters after @ before searching'))
        .setDesc(
          t(
            'How many characters you type after @ or @@ before the search popup opens. 0 opens it immediately with your most recent references; 1 or 2 wait for that many characters. Raise it if the popup feels intrusive.'
          )
        )
        .addDropdown((dropdown) =>
          dropdown
            .addOption('0', t('0 — open immediately with recent references'))
            .addOption('1', t('1 character'))
            .addOption('2', t('2 characters'))
            .setValue(String(this.plugin.settings.citeSearchMinChars ?? 0))
            .onChange((value) => {
              this.plugin.settings.citeSearchMinChars = Number(value) || 0;
              void this.plugin.saveSettings();
            })
        );

      new Setting(containerEl)
        .setName(t('Allow spaces in @ searches'))
        .setDesc(
          t(
            'Search several words from one @: with this on, “@bourdieu dist” keeps the popup open across the space and closes at a period, question mark, or when you press Escape or move the cursor. Turn it off if you would rather a space end the search.'
          )
        )
        .addToggle((toggle) =>
          toggle
            .setValue(this.plugin.settings.citeSearchAllowSpaces !== false)
            .onChange((value) => {
              this.plugin.settings.citeSearchAllowSpaces = value;
              void this.plugin.saveSettings();
            })
        );
    }

    const configuredStyle = this.plugin.settings.cslStyleURL;
    const defaultStyle =
      cslListRaw.find((item) => item.value === configuredStyle) ||
      (configuredStyle
        ? { value: configuredStyle, label: configuredStyle }
        : undefined);

    ReactDOM.render(
      <SettingItem name={t('Citation style')}>
        <SearchSelect
          placeholder={t('Search...')}
          defaultValue={defaultStyle}
          search={searchCSL}
          isClearable
          onChange={(selection) => {
            this.plugin.settings.cslStyleURL = selection?.value;
            void this.plugin.saveSettings(() => {
              void this.plugin.bibManager.reinit(false);
            });
          }}
        />
      </SettingItem>,
      containerEl.createDiv('sw-setting-item setting-item')
    );

    new Setting(containerEl)
      .setName(t('Custom citation style'))
      .setDesc(
        t(
          'Path to a CSL file (vault-relative or absolute). Overrides the style selected above. Can be overridden per-note via the "csl" or "citation-style" frontmatter key — a bare Zotero style name, a path, or a URL.'
        )
      )
      .then((setting) => {
        let pathText: TextComponent;
        setting.addText((text) => {
          pathText = text;
          text.setValue(this.plugin.settings.cslStylePath ?? '').onChange((value) => {
            this.plugin.settings.cslStylePath = value;
            void this.plugin.saveSettings(() => {
              void this.plugin.bibManager.reinit(false);
            });
          });
        });
        if (Platform.isDesktop) {
          setting.addButton((btn) => {
            btn.setButtonText(t('Browse Zotero styles…')).onClick(() => {
              new ZoteroStylePicker(this.app, this.plugin, (style) => {
                this.plugin.settings.cslStylePath = style.path;
                void this.plugin.saveSettings(() => {
                    void this.plugin.bibManager.reinit(false);
                });
                // Refresh the text input to show the chosen path.
                if (pathText?.inputEl) {
                  pathText.inputEl.value = style.path;
                }
                this.display();
              }).open();
            });
          });
        }
      });

    const defaultLanguage = langListRaw.find(
      (item) => item.value === this.plugin.settings.cslLang
    );

    ReactDOM.render(
      <SettingItem
        name={t('Citation style language')}
        description={
          <>
            {t(
              `This can be overridden on a per-file basis by setting "lang" or "citation-language" in the file's frontmatter. A language code must be used when setting the language via frontmatter.`
            )}{' '}
            <a
              href="https://github.com/citation-style-language/locales/blob/master/locales.json"
              target="_blank"
            >
              {t('See here for a list of available language codes')}
            </a>
            .
          </>
        }
      >
        <SearchSelect
          placeholder={t('Search...')}
          defaultValue={defaultLanguage}
          search={searchCSLLangs}
          isClearable
          onChange={(selection) => {
            if (selection) {
              this.plugin.settings.cslLang = selection.value;
              void this.plugin.saveSettings(() => {
                void this.plugin.bibManager.reinit(false);
              });
            }
          }}
        />
      </SettingItem>,
      containerEl.createDiv('sw-setting-item setting-item')
    );

    new Setting(containerEl)
      .setName(t('Process linked citations'))
      .setDesc(
        t(
          'Recognize [[@key]] and [[@key|see @, p. 6]] linked citations: include them in the reference list and render them as formatted inline citations in live preview. The @ placeholder inside an alias expands to the link\'s own citekey. Aliases without a citekey (e.g. [[@key|Just a label]]) are left untouched. On by default — this is the plugin\'s core feature.'
        )
      )
      .addToggle((text) =>
        text
          .setValue(this.plugin.settings.renderLinkCitations !== false)
          .onChange((value) => {
            this.plugin.settings.renderLinkCitations = value;
            this.plugin.settings.formatLinkAliases = value;
            void this.plugin.saveSettings();
          })
      );

    new Setting(containerEl)
      .setName(t('Render live preview inline citations'))
      .setDesc(
        t(
          'Convert [@pandoc] citations to formatted inline citations in live preview mode.'
        )
      )
      .addToggle((text) =>
        text
          .setValue(!!this.plugin.settings.renderCitations)
          .onChange((value) => {
            this.plugin.settings.renderCitations = value;
            void this.plugin.saveSettings();
          })
      );

    new Setting(containerEl)
      .setName(t('Render reading mode inline citations'))
      .setDesc(
        t(
          'Convert [@pandoc] citations to formatted inline citations in reading mode.'
        )
      )
      .addToggle((text) =>
        text
          .setValue(!!this.plugin.settings.renderCitationsReadingMode)
          .onChange((value) => {
            this.plugin.settings.renderCitationsReadingMode = value;
            void this.plugin.saveSettings();
          })
      );

    new Setting(containerEl)
      .setName(t('Link citations to literature notes'))
      .setDesc(
        t(
          'Make rendered [@citekey] citations clickable links to their literature note. Only applies when a note with the matching citekey name exists — dead-link citations are not linked.'
        )
      )
      .addToggle((text) =>
        text
          .setValue(!!this.plugin.settings.renderCitationsAsLinks)
          .onChange((value) => {
            this.plugin.settings.renderCitationsAsLinks = value;
            void this.plugin.saveSettings();
          })
      );

    new Setting(containerEl)
      .setName(t('Folders excluded from vault-wide conversion'))
      .setDesc(
        t(
          'The two commands that convert citations across the whole vault ("Convert pandoc citations to linked citations (vault)" and "Revert linked citations to pandoc-style citations (vault)") skip these folders, so documentation and archived material are never rewritten. Comma-separated, vault-root relative. "docs" and "src" are always skipped.'
        )
      )
      .addText((text) =>
        text
          .setPlaceholder('Archive, old notes')
          .setValue(this.plugin.settings.convertExcludeFolders ?? '')
          .onChange((value) => {
            this.plugin.settings.convertExcludeFolders = value.trim();
            void this.plugin.saveSettings();
          })
      );

    new Setting(containerEl)
      .setName(t('Folders to index for citations'))
      .setDesc(
        t(
          'Which folders ScholarWeft scans for citekeys to keep its citation index (used by warm-up and “create notes for cited works lacking notes”). Comma-separated glob patterns relative to the vault root: * matches within one folder name, ** across folders. Empty = every folder. Example: _*'
        )
      )
      .addText((text) =>
        text
          .setPlaceholder('_*')
          .setValue(this.plugin.settings.citationIndexInclude ?? '')
          .onChange((value) => {
            this.plugin.settings.citationIndexInclude = value.trim();
            void this.plugin.saveSettings();
            this.plugin.scheduleCitationIndexRebuild();
          })
      );

    new Setting(containerEl)
      .setName(t('Folders excluded from the citation index'))
      .setDesc(
        t(
          'Folders left out of the citation index, applied after the include list (so it always wins). Comma-separated glob patterns relative to the vault root. Example: _7 Sources'
        )
      )
      .addText((text) =>
        text
          .setPlaceholder('_7 Sources')
          .setValue(this.plugin.settings.citationIndexExclude ?? '')
          .onChange((value) => {
            this.plugin.settings.citationIndexExclude = value.trim();
            void this.plugin.saveSettings();
            this.plugin.scheduleCitationIndexRebuild();
          })
      );

    new Setting(containerEl)
      .setName(t('Hide links in references'))      .setDesc(t('Replace links with link icons to save space.'))
      .addToggle((text) =>
        text.setValue(!!this.plugin.settings.hideLinks).onChange((value) => {
          this.plugin.settings.hideLinks = value;
          void this.plugin.saveSettings();
        })
      );

    new Setting(containerEl)
      .setName(t('Show PDF links in references'))
      .setDesc(
        t(
          'Add per-entry PDF-open icons to the bibliography and use PDFs as the tooltip link fallback. Off by default: "Open in Zotero" already reveals every attachment, and fetching the PDF list costs a per-citekey Zotero request.'
        )
      )
      .addToggle((text) =>
        text
          .setValue(!!this.plugin.settings.showPdfLinks)
          .onChange((value) => {
            this.plugin.settings.showPdfLinks = value;
            void this.plugin.saveSettings();
            // PDF state lives in the rendered bibliography — refresh the
            // active view so buttons appear/disappear immediately.
            void this.plugin.processReferences();
          })
      );

    new Setting(containerEl)
      .setName(t('Prioritize citation completion'))
      .setDesc(
        t(
          'Use this plugin\'s citation search for "@" completions. When ON, typing "[@key" (or "[[" followed by "@") searches the Zotero/bibliography index with citekey-first fuzzy matching. When OFF, plain "[@key" yields to another plugin\'s suggester; "[[@key" is still always handled by this plugin since Obsidian\'s link search can\'t see unimported references.'
        )
      )
      .addToggle((toggle) =>
        toggle
          .setValue(this.plugin.settings.prioritizeCiteKeyCompletion ?? true)
          .onChange((value) => {
            this.plugin.settings.prioritizeCiteKeyCompletion = value;
            void this.plugin.saveSettings();
          })
      );

    const showDeco = this.plugin.settings.showCitationDecorations ?? true;

    new Setting(containerEl)
      .setName(t('Citation decoration'))
      .setDesc(
        t(
          'Underline citation keys in the editor to show their status at a glance: pandoc citations get a faint dotted underline, [[@linked]] citations with a literature note get a coloured underline, and [[@linked]] citations without one get a different colour. Use the colour pickers below to customise each state.'
        )
      )
      .addToggle((toggle) =>
        toggle
          .setValue(showDeco)
          .onChange((value) => {
            this.plugin.settings.showCitationDecorations = value;
            void this.plugin.saveSettings();
            this.display();
          })
      );

    // ── Decoration color pickers (only when decoration is on) ───────────────
    if (showDeco) {
      const makeColorPicker = (
        name: string,
        desc: string,
        settingKey: 'decorationColorUnlinked' | 'decorationColorLinked' | 'decorationColorUnimported',
        cssVar: string
      ) => {
        new Setting(containerEl)
          .setName(t(name))
          .setDesc(t(desc))
          .then((setting) => {
            const savedVal: string | undefined = (
        this.plugin.settings as unknown as Record<string, unknown>
      )[settingKey] as string | undefined;
            const cssVal = savedVal ??
              getComputedStyle(document.body).getPropertyValue(cssVar).trim();
            const m = cssVal.match(/^(#[0-9a-fA-F]{3,8})/);
            const hexRaw = m ? m[1] : '#888888';
            const expandHex = (h: string) => {
              if (h.length === 4) return '#' + h[1].repeat(2) + h[2].repeat(2) + h[3].repeat(2);
              if (h.length === 5) return '#' + h[1].repeat(2) + h[2].repeat(2) + h[3].repeat(2);
              return h.slice(0, 7);
            };

            const colorInput = setting.controlEl.createEl('input');
            colorInput.type = 'color';
            colorInput.value = expandHex(hexRaw);
            Object.assign(colorInput.style, {
              width: '2.4em', height: '1.8em', padding: '1px 2px', cursor: 'pointer',
              border: '1px solid var(--background-modifier-border)',
              borderRadius: 'var(--radius-s)',
              background: 'var(--background-modifier-form-field)',
              marginRight: '6px', verticalAlign: 'middle',
            });

            const textInput = setting.controlEl.createEl('input');
            textInput.type = 'text';
            textInput.value = savedVal ?? cssVal;
            textInput.setAttribute('spellcheck', 'false');
            Object.assign(textInput.style, {
              width: '7em', fontFamily: 'var(--font-monospace)', fontSize: 'var(--font-ui-small)',
            });

            const applyColor = (val: string) => {
              (this.plugin.settings as unknown as Record<string, unknown>)[settingKey] = val;
              document.body.style.setProperty(cssVar, val);
              void this.plugin.saveSettings();
            };

            colorInput.addEventListener('input', () => {
              textInput.value = colorInput.value;
              applyColor(colorInput.value);
            });

            textInput.addEventListener('change', () => {
              const val = textInput.value.trim();
              const m6 = val.match(/^#([0-9a-fA-F]{6})$/);
              const m3 = val.match(/^#([0-9a-fA-F]{3})$/);
              if (m6) colorInput.value = val;
              else if (m3) colorInput.value = '#' + m3[1][0].repeat(2) + m3[1][1].repeat(2) + m3[1][2].repeat(2);
              applyColor(val);
            });
          });
      };

      makeColorPicker(
        'Pandoc citation underline color',
        'Underline color for unlinked [@pandoc] citations in the editor.',
        'decorationColorUnlinked', '--sw-citation-underline-color-unlinked'
      );
      makeColorPicker(
        'Linked [[@]] citation underline — has note',
        'Underline color for [[@key]] citations that have a matching literature note.',
        'decorationColorLinked', '--sw-wikilink-linked-color'
      );
      makeColorPicker(
        'Linked [[@]] citation underline — no note yet',
        'Underline color for [[@key]] citations that do not yet have a literature note.',
        'decorationColorUnimported', '--sw-wikilink-unimported-color'
      );
    }

    // ── Decoration preview: source markup → reading-mode output ─────────────
    {
      const row = containerEl.createDiv({ cls: 'setting-item' });
      const info = row.createDiv({ cls: 'setting-item-info' });
      info.createDiv({ cls: 'setting-item-name', text: t('Preview') });
      info.createDiv({
        cls: 'setting-item-description',
        text: t('Editor markup (left) → reading-mode output (right).'),
      });
      const control = row.createDiv({ cls: 'setting-item-control' });
      const preview = control.createDiv({
        cls: 'sw-deco-preview' + (showDeco ? ' sw-decorations' : ''),
      });

      // Helper: one row of markup (plain left) → rendered text (decorated right).
      // keyCls carries the status class (sw-prev-pandoc etc.); the CSS decoration
      // is applied to the RIGHT span so the raw markup stays undecorated.
      const addRow = (
        open: string, key: string, close: string,
        keyCls: string,
        rendered: string, renderedCls = ''
      ) => {
        const r = preview.createDiv({ cls: 'sw-prev-row' });
        const left = r.createSpan({ cls: 'sw-prev-left' });
        left.createSpan({ cls: 'sw-prev-bracket', text: open });
        left.createSpan({ cls: 'sw-prev-key', text: key });
        left.createSpan({ cls: 'sw-prev-bracket', text: close });
        r.createSpan({ cls: 'sw-prev-arrow', text: '→' });
        // keyCls on the rendered span so CSS decoration targets the right side.
        r.createSpan({ cls: `sw-prev-rendered ${keyCls} ${renderedCls}`.trim(), text: rendered });
      };

      // [@jones1999] — pandoc citation, resolved (unlinked)
      addRow('[', '@jones1999', ']', 'sw-prev-pandoc', '(Jones 1999)');
      // [[@smith2000|@, has note]] — wikilink, has literature note
      addRow('[[', '@smith2000|@, has note', ']]', 'sw-prev-linked', '(Smith 2000, has note)');
      // [[@sanchez2001|@, no note]] — wikilink, no literature note yet
      addRow('[[', '@sanchez2001|@, no note', ']]', 'sw-prev-unimported', '(Sanchez 2001, no note)');
      // [[@nothing1899]] — unresolved citekey
      addRow('[[', '@nothing1899', ']]', 'sw-prev-unresolved-key', '@nothing1899', 'sw-prev-unresolved-val');
    }

    new Setting(containerEl)
      .setName(t('Show citekey tooltips'))
      .setDesc(
        t(
          'Hovering over a citekey opens a tooltip showing the formatted citation, an abstract preview, and buttons to open the item in Zotero, open its PDF, and create or navigate to its literature note.'
        )
      )
      .addToggle((text) =>
        text
          .setValue(!!this.plugin.settings.showCitekeyTooltips)
          .onChange((value) => {
            this.plugin.settings.showCitekeyTooltips = value;
            void this.plugin.saveSettings();
          })
      );

    new Setting(containerEl)
      .setName(t('Tooltip delay'))
      .setDesc(
        t(
          'Set the amount of time (in milliseconds) to wait before displaying tooltips.'
        )
      )
      .addSlider((slider) => {
        slider
          .setDynamicTooltip()
          .setLimits(0, 7000, 100)
          .setValue(this.plugin.settings.tooltipDelay)
          .onChange((value) => {
            this.plugin.settings.tooltipDelay = value;
            void this.plugin.saveSettings();
          });
      });

    new Setting(containerEl)
      .setName(t('Mobile tap action'))
      .setDesc(
        t(
          'What happens when you tap a citation on mobile. On desktop, hover tooltips are used instead.'
        )
      )
      .addDropdown((dd) =>
        dd
          .addOption('show', t('Show citation info'))
          .addOption('copy', t('Copy citation to clipboard'))
          .addOption('link', t('Open link (Zotero → PDF → URL)'))
          .setValue(this.plugin.settings.mobileClickAction ?? 'show')
          .onChange((value) => {
            this.plugin.settings.mobileClickAction = value as 'show' | 'copy' | 'link';
            void this.plugin.saveSettings();
          })
      );
  }

  // ── Literature note import ──────────────────────────────────────────────────

  private renderLiteratureNotes(containerEl: HTMLElement): void {
    renderDependencyNote(
      this.app,
      containerEl,
      ['zotero'],
      t('Creating literature notes needs Zotero for citekey and metadata lookup.'),
      (_note, list) => {
        const li = list.createEl('li');
        li.appendText('For consistent citekeys, install ');
        li
          .createEl('a', { text: 'Better BibTeX', href: DEPENDENCIES.bbt.url })
          .setAttr('target', '_blank');
        li.appendText(' in Zotero and set ');
        li.createEl('code', { text: 'Citation key formula' });
        li.appendText(' (Zotero → Settings → Better BibTeX) to ');
        li.createEl('code', { text: BBT_CITEKEY_FORMULA });
        li.appendText('.');
      }
    );


    // Vault-wide maintenance: re-render every literature note. A BUTTON here
    // rather than a command, so the command list stays focused on per-note
    // actions. This is the explicit repair path, so it refetches children and
    // catches annotation deletions that the incremental sync cannot see.
    new Setting(containerEl)
      .setName(t('Update all literature notes'))
      .setDesc(
        t(
          'Re-render every literature note from its Zotero item, fetching current annotations and attachments. Only the managed frontmatter fields and the annotations region change. This can take a while for a large library.'
        )
      )
      .addButton((btn) =>
        btn.setButtonText(t('Update all notes')).onClick(async () => {
          btn.setDisabled(true);
          try {
            await this.plugin.updateAllLiteratureNotes();
          } finally {
            btn.setDisabled(false);
          }
        })
      );

    new Setting(containerEl)
      .setName(t('Insert literature notes for linked citations'))
      .setDesc(
        t(
          'What to do when a linked citation ([[@key]]) has no literature note yet. Notes are created quietly from Zotero — never opened.'
        )
      )
      .then((setting) => {
        const makeRadio = (label: string, value: MissingLinkedNoteAction) => {
          const wrap = setting.controlEl.createEl('label', {
            cls: 'sw-auto-update-radio',
          });
          const input = wrap.createEl('input', { type: 'radio' });
          input.name = 'sw-radio-missing-linked-notes';
          input.checked =
            (this.plugin.settings.missingLinkedNoteAction ?? 'never') === value;
          input.addEventListener('change', () => {
            this.plugin.settings.missingLinkedNoteAction = value;
            void this.plugin.saveSettings();
          });
          wrap.appendText(' ' + label);
        };
        makeRadio(
          t('Ensure literature notes exist for all linked citations'),
          'all'
        );
        makeRadio(
          t('Insert a literature note whenever a linked citation is inserted'),
          'onInsert'
        );
        makeRadio(
          t("Don't insert missing literature notes for linked citations"),
          'never'
        );
      });

    new Setting(containerEl)
      .setName(t('Import literature note when clicking an unresolved @citekey link'))
      .setDesc(
        t(
          'When you click an unresolved [[@citekey]] link, import that item from Zotero and replace the empty link stub with the literature note. Only empty @citekey notes are affected.'
        )
      )
      .addToggle((toggle) =>
        toggle
          .setValue(this.plugin.settings.importLitNoteOnLinkClick !== false)
          .onChange(async (value) => {
            this.plugin.settings.importLitNoteOnLinkClick = value;
            await this.plugin.saveSettings();
          })
      );


    // Folder where ScholarWeft's own notes go: shown with the own import (the
    // default), because that is the path whose output it controls. It sits
    // directly under the toggle so the pairing is obvious.
      new Setting(containerEl)
        .setName(t('Literature notes folder'))
        .setDesc(
          t(
            'Vault folder where literature notes are created (relative to the vault root). Leave blank to create them at the vault root.'
          )
        )
        .addText((text) => {
          text
            .setPlaceholder(DEFAULT_LITERATURE_NOTE_FOLDER)
            .setValue(this.plugin.settings.literatureNoteFolder ?? '')
            .onChange((value) => {
              this.plugin.settings.literatureNoteFolder = value;
              void this.plugin.saveSettings();
            });
          new FolderSuggest(this.app, text.inputEl);
        });

      const useDefaultTemplate =
        this.plugin.settings.useDefaultNoteTemplate !== false;

      new Setting(containerEl)
        .setName(t('Use the default template'))
        .setDesc(
          t(
            "Render notes with ScholarWeft's bundled literature-note template. Turn this off to render with a template of your own instead."
          )
        )
        .addToggle((toggle) =>
          toggle.setValue(useDefaultTemplate).onChange((value) => {
            this.plugin.settings.useDefaultNoteTemplate = value;
            void this.plugin.saveSettings();
            this.display();
          })
        );

      if (!useDefaultTemplate) {
        new Setting(containerEl)
          .setName(t('Template file'))
          .setDesc(
            t(
              'Vault file that renders your literature notes. Pick a copy of the default template, or your own .eta.md file.'
            )
          )
          .addText((text) => {
            text
              .setPlaceholder('Templates/sw-note.eta.md')
              .setValue(this.plugin.settings.noteTemplatePath ?? '')
              .onChange((value) => {
                this.plugin.settings.noteTemplatePath = value.trim();
                void this.plugin.saveSettings();
              });
            new NoteTemplateSuggest(this.app, text.inputEl);
          })
          .addButton((button) =>
            button.setButtonText(t('Browse…')).onClick(() => {
              new NoteTemplatePickerModal(this.app, (path) => {
                this.plugin.settings.noteTemplatePath = path;
                void this.plugin.saveSettings();
                this.display();
              }).open();
            })
          );
      }

      new Setting(containerEl)
        .setName(t('Copy the default template to your vault'))
        .setDesc(
          t(
            "Write a copy of ScholarWeft's bundled template into a folder in your vault, so you can edit it and pick it as your template file. The copy is not overwritten by plugin updates."
          )
        )
        .addButton((button) =>
          button.setButtonText(t('Copy template')).onClick(() => {
            new VaultFolderPickerModal(this.app, (folder) => {
              void this.copyTemplateToFolder(folder);
            }).open();
          })
        );

      new Setting(containerEl)
        .setName(t('Excerpt-image folder'))
        .setDesc(
          t(
            'Vault folder that annotation excerpt images are copied into (relative to the vault root; default Attachments). Obsidian cannot display Zotero\'s file:// cache paths, so images are copied in and linked as ![[…]].'
          )
        )
        .addText((text) =>
          text
            .setPlaceholder('Attachments')
            .setValue(this.plugin.settings.ownNoteImageFolder ?? '')
            .onChange((value) => {
              this.plugin.settings.ownNoteImageFolder = value.trim();
              void this.plugin.saveSettings();
            })
        );

      new Setting(containerEl)
        .setName(t('Open a single imported note'))
        .setDesc(
          t(
            'When you import exactly one literature note, open it. Turn off to import quietly.'
          )
        )
        .addToggle((toggle) =>
          toggle
            .setValue(this.plugin.settings.openImportedNote !== false)
            .onChange((value) => {
              this.plugin.settings.openImportedNote = value;
              void this.plugin.saveSettings();
            })
        );

      new Setting(containerEl)
        .setName(t('Literature notes from other plugins'))
        .setDesc(
          t(
            'What to do with literature notes ScholarWeft does not manage — created by another plugin, or imported without an identity property. Ask (default) prompts when you update one; Always adopt takes them over; Never touch leaves them alone.'
          )
        )
        .addDropdown((drop) =>
          drop
            .addOption('ask', t('Ask each time'))
            .addOption('convert', t('Always adopt'))
            .addOption('leave', t('Never touch them'))
            .setValue(this.plugin.settings.ownNoteZotLitHandling ?? 'ask')
            .onChange((value) => {
              this.plugin.settings.ownNoteZotLitHandling = value as
                | 'ask'
                | 'convert'
                | 'leave';
              void this.plugin.saveSettings();
            })
        );

      // One control shape for every on/off setting: Obsidian's slider-style
      // toggle. These three are tri-state in storage (`undefined` = not yet
      // chosen, so the first occurrence asks), which a toggle shows as OFF; the
      // description says so, and choosing either way records a real answer.
      const autoUpdateToggle = (
        name: string,
        desc: string,
        get: () => boolean | undefined,
        set: (v: boolean) => void
      ) => {
        new Setting(containerEl)
          .setName(t(name))
          .setDesc(t(desc))
          .addToggle((toggle) =>
            toggle.setValue(get() === true).onChange((value) => set(value))
          );
      };

      autoUpdateToggle(
        'Update literature notes automatically',
        'When a Zotero item changes — its metadata, or one of its annotations or attachments — re-render its literature note automatically (managed frontmatter fields and the annotations region only; your own writing is untouched). Until you choose, ScholarWeft asks before the first change.',
        () => this.plugin.settings.autoUpdateNotes,
        (v) => {
          this.plugin.settings.autoUpdateNotes = v;
          void this.plugin.saveSettings();
        }
      );

      autoUpdateToggle(
        'Update citekeys automatically',
        'When Zotero gives a reference a new citekey, rename its literature note (and its associated files) and update citations across the vault. Until you choose, ScholarWeft asks the first time it happens.',
        () => this.plugin.settings.autoUpdateCitekeys,
        (v) => {
          this.plugin.settings.autoUpdateCitekeys = v;
          void this.plugin.saveSettings();
        }
      );

      autoUpdateToggle(
        'Update notes when the template changes',
        'When the literature-note template changes, update every note that was rendered with the old template. Until you choose, ScholarWeft asks the first time it happens.',
        () => this.plugin.settings.autoUpdateTemplate,
        (v) => {
          this.plugin.settings.autoUpdateTemplate = v;
          void this.plugin.saveSettings();
        }
      );

      new Setting(containerEl)
        .setName(t('Child-note heading level'))
        .setDesc(
          t(
            'Heading level (1–6) that an inlined Zotero child note\'s own top heading is shifted to. 3 puts it one level below the "## Notes" heading.'
          )
        )
        .addSlider((slider) =>
          slider
            .setLimits(1, 6, 1)
            .setValue(this.plugin.settings.ownNoteNotesHeadingLevel ?? 3)
            .setDynamicTooltip()
            .onChange((value) => {
              this.plugin.settings.ownNoteNotesHeadingLevel = value;
              void this.plugin.saveSettings();
            })
        );

  }

  // ── Addons for displaying and linking notes ──────────────────────────────

  /**
   * Optional, self-contained add-ons that shape how notes look and link:
   * the Basic note template for new notes, and YAML property formatting.
   * Deliberately independent of the literature-note import path.
   */
  private renderAddons(containerEl: HTMLElement): void {
    containerEl.createEl('p', {
      text: t(
        'Optional add-ons that help your notes display and link consistently. Neither needs an external tool.'
      ),
    });

    if (Platform.isDesktop) {
      this.renderCompanionSetting(containerEl, {
        pluginId: 'templater-obsidian',
        name: 'Install the Basic note template and apply it to new notes',
        readyDesc:
          'Installs the Basic note template and sets Templater to apply it by default to every note you manually create in your vault. The template adds four properties at the top of each note that help you situate and connect all notes in your vault: created date, larger category ("up"), related notes, and alternative names ("aliases"). It lives in its own folder ("sw-markdown-templates/"), so your own templates and other Templater rules are left untouched. If new notes still start empty, open Templater\'s settings, turn on "Trigger Templater on new file creation", and confirm its warning.',
        actionLabel: 'Install and set up',
        reinstallLabel: 'Reinstall and set up',
        isInstalled: () => this.templatesInstalled(SW_MARKDOWN_FOLDER),
        openSettingsId: 'templater-obsidian',
        openSettingsLabel: 'Open Templater settings',
        run: async () => {
          await installTemplaterTemplatesWithNotice(this.plugin);
        },
        uninstall: async () => {
          const r = await uninstallTemplaterTemplates(this.plugin);
          if (r.error) new Notice(`ScholarWeft: ${r.error}`, 8000);
          else {
            const extra = r.restoredRule
              ? ` Your own "/" template rule (${r.restoredRule}) was restored.`
              : '';
            new Notice(
              `ScholarWeft: removed the Basic note template.${extra}`,
              8000
            );
          }
        },
      });
    }

    this.renderYamlFormatting(containerEl);
  }

  /**
   * "Format YAML properties": styling for the title / short-title / up /
   * related properties. The CSS is in the plugin's stylesheet, activated by a
   * body class; these controls set the two configurable values.
   */
  private renderYamlFormatting(containerEl: HTMLElement): void {
    const enabled = this.plugin.settings.yamlFormattingEnabled === true;

    new Setting(containerEl)
      .setName(t('Format YAML properties'))
      .setDesc(
        t(
          'Makes the title, short-title, up, and related properties stand out in the Properties view (a larger, highlighted title; arrows on the up/related pills). Applied directly by the plugin; turn it off to remove the styling.'
        )
      )
      .addToggle((toggle) =>
        toggle.setValue(enabled).onChange(async (value) => {
          this.plugin.settings.yamlFormattingEnabled = value;
          await this.plugin.saveSettings();
          await applyYamlFormatting(this.plugin, value);
          this.display();
        })
      );

    if (!enabled) return;

    new Setting(containerEl)
      .setName(t('Title background'))
      .setDesc(t('Colour behind the title and short-title property values.'))
      .addColorPicker((picker) =>
        picker
          .setValue(
            this.plugin.settings.yamlTitleBackground ??
              DEFAULT_YAML_TITLE_BACKGROUND
          )
          .onChange(async (value) => {
            this.plugin.settings.yamlTitleBackground = value;
            await this.plugin.saveSettings();
            await applyYamlFormatting(this.plugin, true);
          })
      );

    new Setting(containerEl)
      .setName(t('Title colour'))
      .setDesc(t('Colour of the title and short-title text. Use a light colour for a dark background.'))
      .addColorPicker((picker) =>
        picker
          .setValue(
            this.plugin.settings.yamlTitleColor ?? DEFAULT_YAML_TITLE_COLOR
          )
          .onChange(async (value) => {
            this.plugin.settings.yamlTitleColor = value;
            await this.plugin.saveSettings();
            await applyYamlFormatting(this.plugin, true);
          })
      );

    new Setting(containerEl)
      .setName(t('Title size'))
      .setDesc(
        t('Font size of the title property value, in rem (1rem = the body text size).')
      )
      .addSlider((slider) =>
        slider
          .setLimits(1, 4, 0.1)
          .setValue(this.plugin.settings.yamlTitleSize ?? DEFAULT_YAML_TITLE_SIZE)
          .setDynamicTooltip()
          .onChange(async (value) => {
            this.plugin.settings.yamlTitleSize = value;
            await this.plugin.saveSettings();
            await applyYamlFormatting(this.plugin, true);
          })
      );
  }

  /**
   * One companion-plugin setting with three states: not installed (offer to
   * fetch + enable it), installed but disabled (offer to enable), and ready
   * (run the ScholarWeft action). Installing fetches the plugin's stable
   * GitHub release; Obsidian then treats it as a normal community plugin.
   */
  /**
   * Are a template folder's files already present in the vault? Used to label
   * the install buttons "Reinstall" so a user can tell a previous run worked.
   * Any markdown file counts — the folder existing with content is the signal.
   */
  private templatesInstalled(folder: string): boolean {
    const dir = this.app.vault.getAbstractFileByPath(folder);
    if (!(dir instanceof TFolder)) return false;
    return dir.children.some((c) => c instanceof TFile && c.extension === 'md');
  }

  /**
   * Copy the bundled note template into a vault folder and select it, so the
   * user can edit their own copy without it being overwritten by a plugin
   * update.
   */
  private async copyTemplateToFolder(folder: string): Promise<void> {
    const path = await copyDefaultTemplateToVault(this.plugin, folder);
    if (!path) {
      new Notice(
        'ScholarWeft: could not read the bundled note template.',
        8000
      );
      return;
    }
    this.plugin.settings.noteTemplatePath = path;
    this.plugin.settings.useDefaultNoteTemplate = false;
    await this.plugin.saveSettings();
    new Notice(
      `ScholarWeft: copied the default template to “${path}”. Your notes now use it — edit the copy to customise.`,
      10000
    );
    this.display();
  }

  private renderCompanionSetting(
    containerEl: HTMLElement,
    cfg: {
      pluginId: string;
      name: string;
      readyDesc: string;
      actionLabel: string;
      /** Shown instead of `actionLabel` when the output already exists, so a
       *  user can tell a previous install succeeded rather than re-running it
       *  out of doubt. */
      reinstallLabel?: string;
      /** Returns true when this setting's output is already present. */
      isInstalled?: () => boolean;
      run: () => Promise<void>;
      /** When provided, the action becomes a CHECKBOX with these semantics:
       *  checked = install and keep up to date; unchecked = remove what we
       *  installed and restore the companion's own settings. */
      uninstall?: () => Promise<void>;
      /** Checkbox label when the option is off (defaults to the setting name). */
      uncheckedLabel?: string;
      /** Optional: id of a settings tab to offer jumping to (e.g. a step the
       *  companion plugin gates behind its own confirmation). */
      openSettingsId?: string;
      openSettingsLabel?: string;
      /** Optional troubleshooting note shown while the plugin isn't enabled
       *  (e.g. "update your Obsidian installer if it won't turn on"). */
      hint?: string;
    }
  ): void {
    const pm = (this.app as unknown as AppInternals).plugins;
    const installed = !!pm?.manifests?.[cfg.pluginId];
    const enabled = !!pm?.plugins?.[cfg.pluginId];
    const setting = new Setting(containerEl).setName(t(cfg.name));
    const rerender = () => {
      try {
        this.display();
      } catch {
        /* ignore */
      }
    };
    if (!installed) {
      // ScholarWeft never downloads or installs another plugin: browse the
      // community directory and install it the normal way, then come back.
      setting.setDesc(
        t(
          'Not installed. Install it from Settings → Community plugins (Browse), then return here.'
        )
      );
      setting.addButton((btn) =>
        btn.setButtonText(t('Open community plugins')).onClick(() => {
          const s = (this.app as unknown as AppInternals).setting;
          s?.open?.();
          s?.openTabById?.('community-plugins');
        })
      );
    } else if (!enabled) {
      setting.setDesc(
        t(
          'Installed but not enabled. Turn it on in Settings → Community plugins, then return here.'
        )
      );
      setting.addButton((btn) =>
        btn.setButtonText(t('Open community plugins')).onClick(() => {
          const s = (this.app as unknown as AppInternals).setting;
          s?.open?.();
          s?.openTabById?.('community-plugins');
        })
      );
    } else {
      setting.setDesc(t(cfg.readyDesc));
      if (cfg.uninstall) {
        // Checkbox semantics: the box IS the opt-in. Checked installs and keeps
        // the output in step with plugin updates; unchecking removes what we
        // added and restores the companion's own settings, so there is a real,
        // discoverable undo rather than a one-way button.
        let on = false;
        try {
          on = !!cfg.isInstalled?.();
        } catch {
          /* treat as off */
        }
        setting.addToggle((toggle) =>
          toggle.setValue(on).onChange(async (value) => {
            toggle.setDisabled(true);
            try {
              if (value) await cfg.run();
              else await cfg.uninstall();
            } finally {
              toggle.setDisabled(false);
              rerender();
            }
          })
        );
        return;
      }
      // "Reinstall" when the output already exists, so a user who ran this
      // before can see it took effect instead of re-running it to be sure.
      let alreadyDone = false;
      try {
        alreadyDone = !!cfg.isInstalled?.();
      } catch {
        /* treat as not installed */
      }
      setting.addButton((btn) =>
        btn
          .setButtonText(
            alreadyDone
              ? t(cfg.reinstallLabel ?? 'Reinstall')
              : t(cfg.actionLabel)
          )
          .onClick(async () => {
            btn.setDisabled(true);
            try {
              await cfg.run();
            } finally {
              btn.setDisabled(false);
              rerender();
            }
          })
      );
      if (cfg.openSettingsId) {
        setting.addButton((btn) =>
          btn
            .setButtonText(t(cfg.openSettingsLabel ?? 'Open plugin settings'))
            .onClick(() => {
              const s = (this.app as unknown as AppInternals).setting;
              s?.open?.();
              s?.openTabById?.(cfg.openSettingsId);
            })
        );
      }
    }
    // Troubleshooting hint, shown until the companion is enabled — the state
    // in which a user is most likely to hit the problem it describes.
    if (cfg.hint && !enabled) {
      containerEl.createEl('p', {
        cls: 'setting-item-description',
        text: t(cfg.hint),
      });
    }
  }

  // ── Document import/export and compilation ──────────────────────────────────

  private renderAuthorNotes(containerEl: HTMLElement): void {
    const auto = this.plugin.settings.autoCreateAuthorNotes !== false;
    new Setting(containerEl)
      .setName(t('Create author notes on link click'))
      .setDesc(
        t(
          'When you click an unresolved author/creator link, fill the new note from the author template and move it to the author folder. Only genuinely empty new notes are touched.'
        )
      )
      .addToggle((toggle) =>
        toggle.setValue(auto).onChange((value) => {
          this.plugin.settings.autoCreateAuthorNotes = value;
          void this.plugin.saveSettings();
        })
      );

    new Setting(containerEl)
      .setName(t('Author notes folder'))
      .setDesc(
        t(
          'Vault folder where author notes are created and where existing author notes are moved. Leave blank to use your literature notes folder + “Authors” (for example “_2 Bibliographic notes/Authors”).'
        )
      )
      .addText((text) => {
        text
          .setPlaceholder('Default: your literature notes folder + Authors')
          .setValue(this.plugin.settings.authorNoteFolder ?? '')
          .onChange((value) => {
            this.plugin.settings.authorNoteFolder = value.trim();
            void this.plugin.saveSettings();
          });
        new FolderSuggest(this.app, text.inputEl);
      });

    const useDefault = this.plugin.settings.useDefaultAuthorTemplate !== false;
    new Setting(containerEl)
      .setName(t('Use the default author template'))
      .setDesc(
        t(
          "Render author notes with ScholarWeft's bundled author template. Turn this off to use your own copy (for example one copied with the button below)."
        )
      )
      .addToggle((toggle) =>
        toggle.setValue(useDefault).onChange((value) => {
          this.plugin.settings.useDefaultAuthorTemplate = value;
          void this.plugin.saveSettings();
          this.display();
        })
      );

    if (!useDefault) {
      new Setting(containerEl)
        .setName(t('Author template file'))
        .setDesc(
          t(
            'Vault file that renders author notes. Pick a copy of the default template, or your own .eta.md file.'
          )
        )
        .addText((text) => {
          text
            .setPlaceholder('Templates/author.eta.md')
            .setValue(this.plugin.settings.authorTemplatePath ?? '')
            .onChange((value) => {
              this.plugin.settings.authorTemplatePath = value.trim();
              void this.plugin.saveSettings();
            });
          new NoteTemplateSuggest(this.app, text.inputEl);
        })
        .addButton((button) =>
          button.setButtonText(t('Browse…')).onClick(() => {
            new NoteTemplatePickerModal(this.app, (path) => {
              this.plugin.settings.authorTemplatePath = path;
              void this.plugin.saveSettings();
              this.display();
            }).open();
          })
        );
    }

    new Setting(containerEl)
      .setName(t('Copy the default author template to your vault'))
      .setDesc(
        t(
          'Write a copy of the bundled author template into a folder in your vault so you can edit it. The copy is not overwritten by plugin updates.'
        )
      )
      .addButton((button) =>
        button.setButtonText(t('Copy template')).onClick(() => {
          new VaultFolderPickerModal(this.app, (folder) => {
            void (async () => {
              const path = await copyAuthorTemplateToVault(this.plugin, folder);
              if (!path) {
                new Notice(
                  'ScholarWeft: could not read the bundled author template.'
                );
                return;
              }
              new Notice(
                `ScholarWeft: copied the default author template to “${path}”. Edit the copy to customise it.`,
                10000
              );
              this.display();
            })();
          }).open();
        })
      );

    new Setting(containerEl)
      .setName(t('Merge existing author notes'))
      .setDesc(
        t(
          'Move notes whose filename exactly matches a creator\'s imported display name — two or more words, or one word with up: "[[Authors]]" — into the author folder and apply the template. Notes that do not match are left alone; term and Midad pages are skipped. Body text and user properties are preserved.'
        )
      )
      .addButton((button) =>
        button.setButtonText(t('Merge now')).onClick(() => {
          void mergeAuthorNotesWithNotice(this.plugin);
        })
      );

    new Setting(containerEl)
      .setName(t('Place new Publications sections'))
      .setDesc(
        t(
          'Where a newly inserted # Publications region goes: after the AI overview, at the top, or at the end. Existing regions are left where they are; only first insertion and the one-time migration use this setting.'
        )
      )
      .addDropdown((dropdown) =>
        dropdown
          .addOption(t('After the AI overview (default)'), 'after-overview')
          .addOption(t('At the top'), 'top')
          .addOption(t('At the end'), 'end')
          .setValue(
            this.plugin.settings.authorPublicationsPlacement ?? 'after-overview'
          )
          .onChange(async (value) => {
            this.plugin.settings.authorPublicationsPlacement =
              value as AuthorSectionPlacement;
            await this.plugin.saveSettings();
          })
      );
  }

  private renderAiOverviews(containerEl: HTMLElement): void {
    new Setting(containerEl).setName(t('LLM overviews')).setHeading();
    containerEl.createEl('p', {
      cls: 'setting-item-description',
      text: t(
        'These settings are shared by the optional author- and work-overview commands. API keys are stored in this vault’s plugin settings.'
      ),
    });

    new Setting(containerEl)
      .setName(t('LLM base URL'))
      .setDesc(
        t(
          'OpenAI-compatible API base URL. The default is Gemini’s OpenAI-compatible endpoint.'
        )
      )
      .addText((text) =>
        text
          .setPlaceholder('https://generativelanguage.googleapis.com/v1beta/openai')
          .setValue(this.plugin.settings.llmBaseUrl ?? '')
          .onChange(async (value) => {
            this.plugin.settings.llmBaseUrl = value.trim();
            await this.plugin.saveSettings();
          })
      );

    new Setting(containerEl)
      .setName(t('LLM model'))
      .setDesc(t('Model id, for example gemini-3.1-flash-lite.'))
      .addText((text) =>
        text
          .setPlaceholder('gemini-3.1-flash-lite')
          .setValue(this.plugin.settings.llmModel ?? '')
          .onChange(async (value) => {
            this.plugin.settings.llmModel = value.trim();
            await this.plugin.saveSettings();
          })
      );

    new Setting(containerEl)
      .setName(t('LLM API key'))
      .setDesc(
        t(
          'API key for the selected OpenAI-compatible provider. It is stored in this vault’s plugin settings.'
        )
      )
      .addText((text) => {
        text
          .setPlaceholder('API key')
          .setValue(this.plugin.settings.llmApiKey ?? '')
          .onChange(async (value) => {
            this.plugin.settings.llmApiKey = value.trim();
            await this.plugin.saveSettings();
          });
        text.inputEl.type = 'password';
      });

    new Setting(containerEl).setName(t('Author overview')).setHeading();
    new Setting(containerEl)
      .setName(t('Enable author overview command'))
      .setDesc(
        t(
          'Show “Generate author overview” on notes with up: "[[Authors]]". The command inserts an “# Overview (AI generated)” section.'
        )
      )
      .addToggle((toggle) =>
        toggle
          .setValue(this.plugin.settings.authorOverviewEnabled === true)
          .onChange(async (value) => {
            this.plugin.settings.authorOverviewEnabled = value;
            await this.plugin.saveSettings();
          })
      );

    new Setting(containerEl)
      .setName(t('Author overview prompt'))
      .setDesc(
        t(
          'Default instructions for the model. The Generate modal pre-fills the full prompt, including the author name and one or two library works, and you can edit all of it before sending.'
        )
      )
      .addTextArea((text) => {
        text
          .setPlaceholder(DEFAULT_AUTHOR_OVERVIEW_PROMPT)
          .setValue(
            this.plugin.settings.authorOverviewPrompt ??
              DEFAULT_AUTHOR_OVERVIEW_PROMPT
          )
          .onChange(async (value) => {
            this.plugin.settings.authorOverviewPrompt = value;
            await this.plugin.saveSettings();
          });
        text.inputEl.rows = 6;
      });

    new Setting(containerEl).setName(t('Work overview')).setHeading();
    new Setting(containerEl)
      .setName(t('Enable work overview command'))
      .setDesc(
        t(
          'Show “Generate work overview” on literature notes. The command inserts an “# Overview (AI generated)” section.'
        )
      )
      .addToggle((toggle) =>
        toggle
          .setValue(this.plugin.settings.workOverviewEnabled === true)
          .onChange(async (value) => {
            this.plugin.settings.workOverviewEnabled = value;
            await this.plugin.saveSettings();
          })
      );

    new Setting(containerEl)
      .setName(t('Work overview prompt'))
      .setDesc(
        t(
          'Default instructions for the model. The Generate modal pre-fills the reference, and you can edit the whole prompt before sending.'
        )
      )
      .addTextArea((text) => {
        text
          .setPlaceholder(DEFAULT_WORK_OVERVIEW_PROMPT)
          .setValue(
            this.plugin.settings.workOverviewPrompt ?? DEFAULT_WORK_OVERVIEW_PROMPT
          )
          .onChange(async (value) => {
            this.plugin.settings.workOverviewPrompt = value;
            await this.plugin.saveSettings();
          });
        text.inputEl.rows = 6;
      });
  }

  private renderDocuments(containerEl: HTMLElement): void {
    renderDependencyNote(
      this.app,
      containerEl,
      ['python', 'pandoc', 'libreoffice', 'latex', 'zotero', 'bbt'],
      t('Compiling, exporting, and importing call external tools. PDF via an ODT/DOCX template needs LibreOffice; PDF via a .tex template needs LuaLaTeX; live citation fields need Zotero (and Better BibTeX for automatic citekeys).')
    );
    const toolStatusEl = containerEl.createDiv({ cls: 'sw-tool-status' });
    void this.renderToolStatus(toolStatusEl);

    // Pandoc is also used by the built-in bibliography parser when set.
    if (Platform.isDesktop) {
      new Setting(containerEl)
        .setName(t('Path to Pandoc (optional)'))
        .setDesc(
          t(
            'Absolute path to the Pandoc executable. Used for document import/export, and (when set) to convert .bib/.yaml files instead of the built-in parser. Leave blank to use the built-in parser for .bib files (works on all platforms).'
          )
        )
        .then((setting) => {
          let inputEl: HTMLInputElement;
          setting.addText((text) => {
            inputEl = text.inputEl;
            text
              .setPlaceholder('/usr/local/bin/pandoc')
              .setValue(this.plugin.settings.pathToPandoc ?? '')
              .onChange((value) => {
                this.plugin.settings.pathToPandoc = value;
                void this.plugin.saveSettings();
                invalidateToolProbe();
              });
          });

          setting.addExtraButton((b) => {
            b.setIcon('magnifying-glass');
            b.setTooltip(t('Auto-detect Pandoc'));
            b.onClick(async () => {
              const found = await findPandoc();
              if (found) {
                inputEl.value = found;
                this.plugin.settings.pathToPandoc = found;
                void this.plugin.saveSettings();
              }
            });
          });
        });
    }

    // Document Compiler commands run the bundled scripts/DocumentCompiler.py via Python 3. Desktop only.
    if (Platform.isDesktop) {
      new Setting(containerEl)
        .setName(t('Path to Python 3 (for Document Compiler)'))
        .setDesc(
          t(
            'Absolute path to the python3 interpreter used by "Compile and export a book, article, or other document" and "Import a Word or ODT document". It must have the lxml and python-docx packages. Leave blank to auto-detect (python3 on PATH, then common install locations).'
          )
        )
        .then((setting) => {
          setting.addText((text) => {
            text
              .setPlaceholder('/usr/local/bin/python3')
              .setValue(this.plugin.settings.pathToPython ?? '')
              .onChange((value) => {
                this.plugin.settings.pathToPython = value;
                void this.plugin.saveSettings();
                invalidateToolProbe();
              });
          });
        });

      new Setting(containerEl)
        .setName(t('Export templates directory (optional)'))
        .setDesc(
          t(
            'Directory of your export templates (.docx, .odt, .tex). Vault-relative (e.g. Export Templates) or absolute. Leave blank to use <vault>/Export Templates/, then the templates bundled with the plugin.'
          )
        )
        .then((setting) => {
          setting.addText((text) =>
            text
              .setPlaceholder('Export templates')
              .setValue(this.plugin.settings.exportTemplatesDir ?? '')
              .onChange((value) => {
                this.plugin.settings.exportTemplatesDir = value;
                void this.plugin.saveSettings();
              })
          );
        });

      new Setting(containerEl)
        .setName(t('Default document language'))
        .setDesc(
          t(
            'Language used when a note has no `lang` property (BCP-47, e.g. en-US, de-DE, ar). It sets the LaTeX hyphenation/main language and the document language for DOCX/ODT. Set `lang:` in a note to override it.'
          )
        )
        .then((setting) => {
          setting.addText((text) =>
            text
              .setPlaceholder('en-US')
              .setValue(this.plugin.settings.exportLanguage ?? '')
              .onChange((value) => {
                this.plugin.settings.exportLanguage = value;
                void this.plugin.saveSettings();
              })
          );
        });

      new Setting(containerEl)
        .setName(t('Default output folder for compiled/exported documents (optional)'))
        .setDesc(
          t(
            'Vault-relative folder where "Compile and export a book, article, or other document" puts the compiled markdown and the exported file. Leave blank to use the source file\'s own folder. Can be changed per-export in the modal.'
          )
        )
        .then((setting) => {
          setting.addText((text) =>
            text
              .setPlaceholder('Export compiled')
              .setValue(this.plugin.settings.defaultOutputDir ?? '')
              .onChange((value) => {
                this.plugin.settings.defaultOutputDir = value;
                void this.plugin.saveSettings();
              })
          );
        });
    }

    new Setting(containerEl)
      .setName(t('Default author name (optional)'))
      .setDesc(
        t(
          'Used as the document author when the note has no `author:` frontmatter property. Leave blank to omit the author field in exported documents.'
        )
      )
      .addText((text) =>
        text
          .setPlaceholder('First last')
          .setValue(this.plugin.settings.defaultAuthor ?? '')
          .onChange((value) => {
            this.plugin.settings.defaultAuthor = value;
            void this.plugin.saveSettings();
          })
      );

    new Setting(containerEl)
      .setName(t('Use Obsidian account name as author fallback'))
      .setDesc(
        t(
          'If enabled and no `author:` property or default author name is set, the display name from your Obsidian account (if signed in) is used instead.'
        )
      )
      .addToggle((toggle) =>
        toggle
          .setValue(this.plugin.settings.useAccountNameAsAuthor ?? false)
          .onChange((value) => {
            this.plugin.settings.useAccountNameAsAuthor = value;
            void this.plugin.saveSettings();
          })
      );

    // ── Custom style mappings ─────────────────────────────────────────────
    {
      const renderMappingList = (listEl: HTMLElement) => {
        listEl.empty();
        const mappings = this.plugin.settings.styleMappings ?? [];
        if (mappings.length === 0) {
          listEl.createEl('p', {
            text: t('No mappings yet. Click "+ Add" to create one.'),
            cls: 'sw-mapping-empty',
          });
          return;
        }
        for (let i = 0; i < mappings.length; i++) {
          const m = mappings[i];
          const row = listEl.createDiv({ cls: 'sw-mapping-row' });

          const cb = row.createEl('input', { type: 'checkbox' });
          cb.title = t('Enable this mapping by default on export');
          cb.checked = m.enabled;
          cb.addEventListener('change', () => {
            mappings[i].enabled = cb.checked;
            void this.plugin.saveSettings();
          });

          const srcInput = row.createEl('input', { type: 'text' });
          srcInput.placeholder = 'Callout type';
          srcInput.value = m.source;
          srcInput.title = t('Callout type or CSS class name (e.g. arabic-poetry)');
          srcInput.classList.add('sw-mapping-input');
          srcInput.addEventListener('change', () => {
            mappings[i].source = srcInput.value.trim();
            void this.plugin.saveSettings();
          });

          row.createSpan({ text: '→', cls: 'sw-mapping-arrow' });

          const nameInput = row.createEl('input', { type: 'text' });
          nameInput.placeholder = 'Style name';
          nameInput.value = m.styleName;
          nameInput.title = t('Style name as defined in the template (e.g. Arabic poetry)');
          nameInput.classList.add('sw-mapping-input', 'sw-mapping-style');
          nameInput.addEventListener('change', () => {
            mappings[i].styleName = nameInput.value.trim();
            void this.plugin.saveSettings();
          });

          const del = row.createEl('button', { text: '🗑', cls: 'sw-mapping-del' });
          del.title = t('Remove this mapping');
          del.addEventListener('click', () => {
            mappings.splice(i, 1);
            void this.plugin.saveSettings();
            renderMappingList(listEl);
          });
        }
      };

      new Setting(containerEl)
        .setName(t('Custom style mappings'))
        .setDesc(
          t(
            'Map callout types (e.g. arabic-poetry) to word-processor style names. ' +
            'Applied during DOCX and ODT export. For multi-style or per-line formatting, ' +
            'add a .lua filter to your Export Templates folder instead.'
          )
        )
        .addToggle((toggle) =>
          toggle
            .setValue(this.plugin.settings.styleMappingsEnabled ?? true)
            .onChange((value) => {
              this.plugin.settings.styleMappingsEnabled = value;
              void this.plugin.saveSettings();
            })
        );

      const listEl = containerEl.createDiv({ cls: 'sw-mapping-list' });
      renderMappingList(listEl);

      const addBtn = containerEl.createEl('button', {
        text: t('+ Add mapping'),
        cls: 'sw-mapping-add',
      });
      addBtn.addEventListener('click', () => {
        if (!this.plugin.settings.styleMappings) this.plugin.settings.styleMappings = [];
        this.plugin.settings.styleMappings.push({
          id: crypto.randomUUID(),
          enabled: true,
          source: '',
          styleName: '',
        });
        void this.plugin.saveSettings();
        renderMappingList(listEl);
      });
    }
  }
}
