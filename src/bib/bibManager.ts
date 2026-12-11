import { EditorView } from '@codemirror/view';
import CSL from 'citeproc';
import type ReferenceList from 'src/main';
import { CSLName, CslEngine, PartialCSLEntry } from './types';
import Fuse from 'fuse.js';
import {
  bibPathsToCSL,
  bibToCSL,
  getBibPath,
  getCSLLocale,
  getCSLStyle,
  isAbsolutePath,
  pathBasename,
  fetchTrashedItemKeysNative,
  fetchChildDeltaNative,
  fetchItemParentNative,
  fetchLibraryVersionNative,
  fetchLibraryChildRowsNative,
  fetchCollectionsNative,
  DEFAULT_ZOTERO_PORT,
} from './helpers';
import { BBTAdapter, NativeAdapter, ZoteroAdapter } from './zotero';
import { SimpleLRU } from './lru';
import { buildCollectionNodes, type CollectionNode } from 'src/template/collections';
import { indexedKeyFor, type NoteContextCollection } from 'src/template/context';
import {
  MIN_MATCH_CHARS,
  TIER_IGNORE_LOCATION,
  TIER_THRESHOLD,
  queryTerms,
  tierWeights,
} from 'src/template/search-tier';
import {
  citekeyMatch,
  passesCoverage,
  scoreEntry,
} from 'src/template/search-score';
import {
  interpretationsFor,
  isSearchableQuery,
} from 'src/template/search-interpret';
import {
  PromiseCapability,
  copyElToClipboard,
  copyTextToClipboard,
  debugLog,
  SW_CACHE_DIR,
} from 'src/helpers';
import {
  RenderedCitation,
  getCitationSegments,
  SegmentType,
  getCitations,
} from 'src/parser/parser';
import { App, FileSystemAdapter, Keymap, MarkdownView, Menu, TFile, debounce, normalizePath, setIcon } from 'obsidian';
import { cite } from 'src/parser/citeproc';
import { getLitNoteForCitekey } from 'src/lit-note';
import type { ZoteroItem } from './zotero-csl';
import { resolveZoteroStylePath } from 'src/settings/ZoteroStylePicker';
import { createOrUpdateOwnNote } from 'src/noteImport';
import { resolveLiteratureNoteFolder } from 'src/template/lit-folder';
import {
  linkedCitekeysIn,
  sweepsNoteOnResolve,
} from 'src/template/missing-notes';
import {
  folderNameSnapshot,
  libraryDisplayName,
  rememberLibraryName,
  seedFolderNames,
} from 'src/template/lit-folder';
import {
  collectChangedItemKeys,
  emptySyncState,
  stableKeyFor,
  type SyncState,
} from 'src/template/zotero-sync';
import {
  currentHash,
  recordTemplateHash,
  type TemplateTimeline,
} from 'src/template/template-history';
import {
  emptyChildrenCache,
  readChildren,
  type ChildrenCacheData,
} from 'src/template/children-cache';
import { buildChildPresence } from 'src/template/child-presence';
import {
  foldDiacritics,
  queryAtoms,
  normTerm,
  setWordCacheLimit,
} from 'src/template/search-match';
import { spellingPrefixes } from 'src/template/search-variants';
import {
  recordQuery,
  recordRecentKey,
  reconcileKeys,
  touchQueryHistory,
  touchRecentKey,
  type QueryEntry,
  type QueryHistoryMap,
  type RecentKeysMap,
} from 'src/template/recent-keys';
import {
  citeOnlyPairs,
  derivedRenameFor,
  planCitekeyReconcile,
  replaceCitekeys,
  scanCitekeys,
  type CitekeyReconcilePlan,
  type DerivedRename,
  type NoteReconcile,
  type ReconcileNote,
} from 'src/template/note-lookup';
import { bodyWithoutFrontmatter, readStableKey } from 'src/template/note-format';
import { IndexScope } from './index-scope';
import { setCiteKeyCache } from 'src/editorExtension';
import equal from 'fast-deep-equal';
import { t } from 'src/lang/helpers';

// Strip diacritics so "Muller" matches "Müller", "Cezanne" matches "Cézanne",
// and (scholarly Arabic) "rasail" matches "rasāʾil". The SAME fold the search
// scorer uses (`foldDiacritics`), so the Fuse index and the scorer agree.
// Applied both when building the index and when normalising search queries.
// Credit: approach from obsidian-citation-extended (MIT).
export const normalizeDiacritics = (s: string): string => foldDiacritics(s);

/**
 * A copy of a CSL entry with its external-link fields removed. citeproc renders
 * whatever variables a style asks for, so the only way to omit a URL/DOI is to
 * not offer them (a style's group or condition on the variable then renders
 * nothing). Used for search-result references, where a clickable URL is noise.
 * Non-mutating, so the shared `bibCache` keeps its fields for every consumer.
 */
export function stripUrlFields(entry: PartialCSLEntry): PartialCSLEntry {
  const copy = { ...entry } as Record<string, unknown>;
  delete copy.URL;
  delete copy.DOI;
  return copy as unknown as PartialCSLEntry;
}

/**
 * Convert a CSL bibliography entry's HTML (as citeproc emits it) to inline
 * markdown for the export pipeline. Emphasis is preserved (`<i>`/`<em>` →
 * `*…*`, `<b>`/`<strong>` → `**…**`); every other tag (links, spans, columns,
 * small-caps) is stripped, leaving the entry's text. Used by
 * `renderReferenceMarkdown` — pandoc/Zotero cannot render an in-body full
 * reference, so the plugin pre-renders it as plain text.
 */
import { cslEntryHtmlToMarkdown } from './csl-markdown';

/**
 * Bump whenever rendering behaviour changes (parser fixes, CSL changes, …)
 * so a persisted rendered-citation cache from an older version is discarded
 * and every note re-renders with the new code. Without this, live preview
 * and reading mode keep serving stale citations from before a code fix.
 */
const RENDER_CACHE_VERSION = 7;

/**
 * Persisted citation-index format version. v2 adds `builtAt` (a scan
 * watermark) so startup can read only files changed since the last scan
 * instead of re-reading every `_N` markdown file. A v1 index (no watermark)
 * is treated as stale and rebuilt once, then persisted as v2.
 */
const CITED_KEYS_INDEX_VERSION = 2;

/**
 * The published-venue text for an entry: the journal title, or the book title
 * for a chapter; the series; and the publisher.
 *
 * Searched by the `@@` tier only. Venue and publisher are broad — many works
 * share a journal — so including them in `@@` would return long lists that are
 * not about the work itself. In `@@` they are a useful final reach: "the
 * article in Past & Present" is a real way to look something up.
 */
function venueTextOf(entry: PartialCSLEntry): string {
  const e = entry as {
    'container-title'?: string;
    'container-title-short'?: string;
    'collection-title'?: string;
    publisher?: string;
  };
  return [
    e['container-title'],
    e['container-title-short'],
    e['collection-title'],
    e.publisher,
  ]
    .filter((v): v is string => typeof v === 'string' && !!v.trim())
    .join(' ');
}

/**
 * The searchable text for an entry's creators.
 *
 * Covers EVERY creator list (authors, editors) and EVERY name part (family,
 * given, literal). Restricting this to `author.family` made first names and
 * editor names unsearchable — works by Aimé Césaire matched only when his name
 * appeared in a title, and nothing matched a book by its editor.
 *
 * Each creator contributes "given family" first so a name typed as written
 * ("aime cesaire") is found contiguously, then the parts on their own.
 */
function authorTextOf(entry: PartialCSLEntry): string {
  const lists: Array<CSLName[] | undefined> = [entry.author, entry.editor];
  const parts: string[] = [];
  for (const list of lists) {
    for (const name of list ?? []) {
      const n = name;
      const family = typeof n?.family === 'string' ? n.family : '';
      const given = typeof n?.given === 'string' ? n.given : '';
      const literal = typeof n?.literal === 'string' ? n.literal : '';
      if (literal) parts.push(literal);
      if (given && family) parts.push(`${given} ${family}`);
      if (family) parts.push(family);
      if (given) parts.push(given);
    }
  }
  return parts.join(' ');
}

/**
 * Any of this plugin's own JSON cache files. Every field is read defensively
 * (`typeof x === 'object'`), so one permissive shape covers them all — and it
 * keeps `JSON.parse` results from being `any` at every access.
 */
interface CacheFile {
  items?: PartialCSLEntry[];
  version?: number;
  builtAt?: number;
  versions?: Record<string, number>;
  lastSearches?: Record<string, unknown>;
  attachments?: Record<string, string>;
  libraryFolders?: Record<string, string>;
  notes?: Record<string, unknown>;
  entries?: Record<string, unknown>;
  keys?: Record<string, unknown>;
  queryHistory?: Record<string, unknown>;
  globalQueryHistory?: Record<string, unknown>;
  recentKeys?: unknown;
  globalRecentKeys?: unknown;
  links?: Record<string, string>;
  pdfs?: Record<string, string[]>;
}

/** A Better BibTeX item, as `item.search` returns it. */
interface BbtItem {
  citekey?: string;
  citationKey?: string;
  attachments?: Array<{ path?: string }>;
}

/** Obsidian's reading-view preview internals (not part of the public API). */
interface PreviewModeLike {
  renderer?: {
    lastText?: string | null;
    sections: Array<{ el: HTMLElement; rendered?: boolean }>;
    queueRender(): void;
  };
  rerender?(force?: boolean): void;
}

// Fuse getFn wrapper that strips diacritics from indexed string fields.
const fuseFn = (obj: PartialCSLEntry, path: string | string[]) => {
  const val = Fuse.config.getFn(obj, path) as string | string[] | undefined;
  if (typeof val === 'string') return normalizeDiacritics(val);
  if (Array.isArray(val)) return val.map(v => typeof v === 'string' ? normalizeDiacritics(v) : v);
  return val;
};

// Citekey-biased: used for single-@ autocomplete.
const fuseSettings = {
  includeMatches: true,
  threshold: 0.35,
  minMatchCharLength: 2,
  getFn: fuseFn,
  keys: [
    { name: 'id', weight: 0.6 },
    { name: 'title', weight: 0.25 },
    { name: 'author.family', weight: 0.1 },
    { name: 'author.literal', weight: 0.05 },
  ],
};

// Title/author-biased: used for @@ full-text autocomplete.
//
// `id` (the citekey) is deliberately NOT a key here. A citekey concatenates
// author and title, so including it let a query beginning with the author's
// surname rank that item above genuine matches — `bourdieu critique` returned
// `bourdieuCeQue1982`, which contains no "critique" anywhere. Citekey search is
// what the plain `@` tier is for.
const fuseTitleSettings = {
  includeMatches: true,
  threshold: TIER_THRESHOLD.title,
  ignoreLocation: TIER_IGNORE_LOCATION.title,
  minMatchCharLength: MIN_MATCH_CHARS,
  getFn: fuseFn,
  keys: (() => {
    const w = tierWeights('title');
    return [
      { name: 'title', weight: w.title },
      // ALL creator name fields, not just the family name: a work is looked up
      // by "Aimé Césaire" as readily as by "Césaire", and a literal/corporate
      // creator has no family name at all.
      { name: 'author.family', weight: w.creators },
      { name: 'author.given', weight: w.creators / 2 },
      { name: 'author.literal', weight: w.creators / 2 },
      { name: 'editor.family', weight: w.creators / 2 },
      { name: 'editor.given', weight: w.creators / 4 },
      { name: 'editor.literal', weight: w.creators / 4 },
    ];
  })(),
};

// `@@`: title + creators + abstract + venue. Abstract is weighted LOWEST so it
// a tiebreaker: an item whose wording merely appears in its abstract must never
// outrank one whose title actually matches.
const fuseAbstractSettings = {
  includeMatches: true,
  threshold: TIER_THRESHOLD.abstract,
  // Essential: without this, a term late in a long abstract is penalised as a
  // poor match and dropped entirely (see search-tier.ts).
  ignoreLocation: TIER_IGNORE_LOCATION.abstract,
  minMatchCharLength: MIN_MATCH_CHARS,
  getFn: fuseFn,
  keys: (() => {
    const w = tierWeights('abstract');
    return [
      { name: 'title', weight: w.title },
      { name: 'author.family', weight: w.creators },
      { name: 'author.given', weight: w.creators / 2 },
      { name: 'author.literal', weight: w.creators / 2 },
      { name: 'editor.family', weight: w.creators / 2 },
      { name: 'editor.given', weight: w.creators / 4 },
      { name: 'editor.literal', weight: w.creators / 4 },
      { name: 'container-title', weight: w.abstract / 2 },
      { name: 'collection-title', weight: w.abstract / 2 },
      { name: 'publisher', weight: w.abstract / 2 },
      { name: 'abstract', weight: w.abstract },
      // No `id` — see fuseTitleSettings.
    ];
  })(),
};

interface ScopedSettings {
  style?: string;
  lang?: string;
  bibliography?: string[];
  /** Resolved paths from the `bibliography` frontmatter key. The plugin loads
   *  these citekeys for blue/yellow/red colour comparison only — the global
   *  engine always handles rendering. */
  snapshotBib?: string[];
}

export interface FileCache {
  keys: Set<string>;
  resolvedKeys: Set<string>;
  unresolvedKeys: Set<string>;
  /** Keys that exist in the global library but are absent from the note's
   *  snapshot .bib (set via the `sw-snapshot` frontmatter key). Render with
   *  the `is-global-only` yellow style — resolvable but not yet snapshotted.
   *  Empty when no snapshot has been taken for this file. */
  globalOnlyKeys: Set<string>;
  bib: HTMLElement;
  citations: RenderedCitation[];
  citeBibMap: Map<string, string>;

  settings: ScopedSettings | null;

  source: {
    bibCache?: Map<string, PartialCSLEntry>;
    fuse?: Fuse<PartialCSLEntry>;
    engine?: CslEngine;
  };
}

/** Disk-serializable subset of FileCache for the persistent render cache. */
interface PersistedNoteCache {
  contentHash: string;
  /** File mtime at render time (ms). Used for a fast synchronous first-paint
   *  validity check (mtime unchanged → content unchanged → cached citations
   *  still apply) without reading the file. */
  mtime: number;
  /** Zotero library version at render time. If it's unchanged now, NO item
   *  could have changed — the whole note replays safely even when per-key
   *  `_version`s are unavailable (e.g. a cache written before _version was
   *  added). */
  libraryVersion: number;
  keys: string[];
  resolvedKeys: string[];
  unresolvedKeys: string[];
  globalOnlyKeys: string[];
  /** Per-citekey Zotero item version at render time. A key whose current
   *  `_version` differs needs its citation groups re-rendered; keys with a
   *  matching version keep their cached render. Absent for .bib-sourced keys
   *  (they have no per-entry version — the .bib file fingerprint covers them). */
  versions: Record<string, number | undefined>;
  /** Per-citekey fingerprint of the entry's author names + issued year.
   *  Disambiguation (initials, year-letters) depends only on these, so if a
   *  changed key's fingerprint is unchanged, EVERY citation in the note is
   *  provably identical and only the bibliography needs rebuilding. */
  authorYearFp: Record<string, string>;
  bibHtml: string | null;
  citations: RenderedCitation[];
  citeBibMap: Record<string, string>;
}

function getFrontmatterString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;

  const trimmed = value.trim();
  return trimmed || undefined;
}

function getFrontmatterStringList(value: unknown): string[] {
  const values = Array.isArray(value) ? value : [value];
  return values
    .map(getFrontmatterString)
    .filter((v): v is string => !!v);
}

// Resolve a frontmatter bibliography path relative to the containing note.
// Returns the path as-is if absolute; otherwise constructs a vault-relative path.
function resolveScopedPath(file: TFile, scopedPath: string): string {
  if (isAbsolutePath(scopedPath)) return scopedPath;
  const noteDir = file.path.split('/').slice(0, -1).join('/');
  return normalizePath(noteDir ? `${noteDir}/${scopedPath}` : scopedPath);
}

// Fast deterministic hash for cache keys (FNV-1a 32-bit → hex).
function fastHash(input: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < input.length; i++) {
    h ^= input.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(16);
}

export function getScopedSettings(file: TFile, app: App): ScopedSettings | null {
  const metadata = app.metadataCache.getFileCache(file);
  const output: ScopedSettings = {};

  if (!metadata?.frontmatter) {
    return null;
  }

  const { frontmatter } = metadata;

  const bibliography = getFrontmatterStringList(frontmatter.bibliography).map(
    (bibPath) => resolveScopedPath(file, bibPath)
  );
  output.bibliography = bibliography.length ? bibliography : undefined;

  // bibliography frontmatter is used for colour comparison (blue/yellow/red)
  // and passed to other tools (Pandoc). the plugin always renders from the global
  // engine — bibliography never overrides the CSL source.
  output.snapshotBib = bibliography.length ? bibliography : undefined;

  output.style =
    getFrontmatterString(frontmatter.csl) ||
    getFrontmatterString(frontmatter['citation-style']) ||
    undefined;
  output.lang =
    getFrontmatterString(frontmatter.lang) ||
    getFrontmatterString(frontmatter['citation-language']) ||
    undefined;

  if (Object.values(output).every((v) => !v)) {
    return null;
  }

  return output;
}

function extractRawLocales(style: string, localeName?: string) {
  const locales = ['en-US'];
  if (localeName) {
    locales.push(localeName);
  }
  if (style) {
    const matches = style.match(/locale="[^"]+"/g);
    if (matches) {
      for (const match of matches) {
        const vals = match.slice(0, -1).slice(8).split(/\s+/);
        for (const val of vals) {
          locales.push(val);
        }
      }
    }
  }
  return normalizeLocales(locales);
}

/**
 * The citeproc module's statics this plugin reads. `citeproc` ships no typings,
 * so the surface is declared here rather than reached through `any`.
 */
const cslModule = CSL as unknown as {
  Engine: new (...args: unknown[]) => CslEngine;
  LANGS?: Record<string, unknown>;
  LANG_BASES?: Record<string, string>;
};

function normalizeLocales(locales: string[]) {
  const obj: Record<string, boolean> = {};
  for (let locale of locales) {
    locale = locale.split('-').slice(0, 2).join('-');
    if (cslModule.LANGS?.[locale]) {
      obj[locale] = true;
    } else {
      locale = locale.split('-')[0];
      const base = cslModule.LANG_BASES?.[locale];
      if (base) {
        locale = base.split('_').join('-');
        obj[locale] = true;
      }
    }
  }
  return Object.keys(obj);
}

/** Outcome of a Zotero library load, so callers can tell an empty library from
 *  an unreachable Zotero (see loadGlobalZBib). */
export interface ZoteroLoadOutcome {
  /** Entries merged into bibCache by this load. */
  entries: number;
  /** Whether a Zotero source was configured and actually attempted. */
  attempted: boolean;
  /** Zotero was unreachable, or a group fetch threw. */
  unreachable: boolean;
}

/** Default CSL style URL, used when no style is configured. */
const DEFAULT_CSL_STYLE =
  'https://raw.githubusercontent.com/citation-style-language/styles/master/apa.csl';

/**
 * A persistent, dismissible banner warning that Zotero can't be reached.
 *
 * Deliberately NOT a modal alert: Zotero may stay closed for a long time, and a
 * modal would block the whole app until it's dismissed. This sits at the top of
 * the workspace, is impossible to miss, offers a Retry button, and goes away by
 * itself once Zotero answers — so the user isn't left reading the console to
 * discover why nothing formats.
 */
class ZoteroOfflineAlert {
  private el: HTMLElement | null = null;
  constructor(
    private readonly app: App,
    private readonly onRetry: () => void
  ) {}

  show(onRetryExternal?: () => void) {
    if (this.el) return;
    // Obsidian's workspace may not be mounted yet (early startup), and on mobile
    // the DOM helpers differ. Fail quietly rather than throw during load.
    const anchor = this.resolveAnchor();
    if (!anchor) return;

    const el = createDiv({ cls: 'sw-zotero-alert' });
    const icon = el.createSpan({ cls: 'sw-zotero-alert-icon' });
    setIcon(icon, 'lucide-plug-zap');
    el.createSpan({
      cls: 'sw-zotero-alert-text',
      text:
        'ScholarWeft: can’t connect to Zotero. Make sure Zotero is open, and that ' +
        'no other vault is connected to it (only one vault can connect at a ' +
        'time). Citations format automatically once it connects.',
    });
    const retry = el.createEl('button', { cls: 'sw-zotero-alert-retry', text: 'Retry now' });
    retry.onClickEvent(() => (onRetryExternal ?? this.onRetry)());
    const dismiss = el.createSpan({ cls: 'sw-zotero-alert-dismiss clickable-icon' });
    setIcon(dismiss, 'lucide-x');
    dismiss.setAttr('aria-label', 'Dismiss');
    dismiss.onClickEvent(() => this.hide());

    anchor.prepend(el);
    this.el = el;
  }

  private resolveAnchor(): HTMLElement | null {
    try {
      const container = this.app?.workspace?.containerEl;
      if (!container) return null;
      return (
        (container.querySelector('.workspace-split.mod-vertical')) ??
        container
      );
    } catch {
      return null;
    }
  }

  hide() {
    this.el?.remove();
    this.el = null;
  }

  get visible() {
    return !!this.el;
  }
}

/** The ranked page a tier search returns; `cancelled` marks an aborted scan. */
export interface TierSearchResult {
  entries: Array<{ entry: PartialCSLEntry; terms: string[] }>;
  total: number;
  cancelled?: boolean;
}

export class BibManager {
  plugin: ReferenceList;
  /**
   * The Obsidian app, taken from the plugin rather than the global `app`.
   * The directory review asks for the plugin's own reference; `plugin` is set in
   * the constructor and cleared on unload, and every caller here runs while the
   * manager is live.
   */
  private get app(): App {
    return this.plugin.app;
  }
  fileCache: SimpleLRU<TFile, FileCache>;
  initPromise: PromiseCapability<void>;
  langCache: Map<string, string> = new Map();
  styleCache: Map<string, string> = new Map();

  bibCache: Map<string, PartialCSLEntry> = new Map();
  fuse: Fuse<PartialCSLEntry>;
  fuseTitle: Fuse<PartialCSLEntry>;
  /** `@@` tier: adds abstract and venue, ranked below title/author/citekey. */
  fuseAbstract: Fuse<PartialCSLEntry>;
  engine: CslEngine;

  /**
   * Per-NOTE citekeys in most-recently-used order (most recent first),
   * persisted to `.scholar-weft/recent-keys.json`. Notes are about different
   * things, so the 0/1/2-character list is scoped to the active note. See
   * `src/template/recent-keys.ts`.
   */
  recentKeys: RecentKeysMap = {};

  /** MRU across ALL notes — the fallback for a note with no history of its own,
   *  so a fresh note still shows something useful. */
  globalRecentKeys: string[] = [];

  /** Zotero child-delta watermark + attachment→item map for auto note-update.
   *  Persisted to `.scholar-weft/sync-state.json`. */
  syncState: SyncState = emptySyncState();

  /** Fetched children per item key + `_version` (`.scholar-weft/children-cache.json`),
   *  so re-rendering an UNCHANGED item never re-fetches attachments/annotations. */
  childrenCache: ChildrenCacheData = emptyChildrenCache();

  /** Template-hash timeline (`.scholar-weft/template-history.json`). */
  templateTimeline: TemplateTimeline = { entries: [] };

  /** Per-note query history, so the 0-character popup can re-run THIS note's
   *  last query and Tab can cycle its earlier ones. Kept per note, so tabbing
   *  away and querying elsewhere does not clobber it. */
  queryHistory: QueryHistoryMap = {};

  /** Global query history — the Tab fallback for a note with no history. */
  globalQueryHistory: QueryEntry[] = [];

  /** True as soon as the Fuse index is built — gates autocomplete independently
   *  of the CSL engine so `@` suggestions are available before citeproc compiles
   *  the citation style. */
  get fuseReady(): boolean {
    return this.fuse != null;
  }

  zCitekeyToLinks: Map<string, string> = new Map();
  zCitekeyToPDFLinks: Map<string, string[]> = new Map();

  /** Persistent citation index: file path → cited citekeys, covering only the
   *  vault's numbered content folders (`_1`, `_2`, …). Built once and updated
   *  incrementally on file changes so vault-wide queries (e.g. "create notes
   *  for cited works lacking notes") don't re-scan every markdown file. */
  citedKeysByFile: Map<string, Set<string>> = new Map();
  citedKeysIndexDirty = false;
  /** Compiled include/exclude scope, rebuilt when the settings change. */
  private indexScope: IndexScope | null = null;
  private indexScopeKey = '\u0000';
  /** Set by `resetCitationIndex` so the empty index is written despite mdCount 0. */
  citationIndexForcePersist = false;
  /** Number of indexable markdown files when the index was last built. */
  indexMdCount = 0;
  /**
   * Wall-clock ms at which the full set of indexable files was last scanned.
   * Any file whose mtime is newer than this is (re)read on the next
   * reconcile; older files are trusted from the persisted index. 0 means
   * "never fully scanned" → the next reconcile reads every file once.
   */
  citedKeysBuiltAt = 0;
  /** In-flight reconcile, so concurrent startup callers share one pass. */
  private citedKeysReconcile: Promise<number> | null = null;

  /** Persistent per-note rendered-citation cache, keyed by note path.
   *  Speeds up restarts: notes whose content + settings + bib source are
   *  unchanged reuse the rendered citations instead of re-running citeproc. */
  private renderedCache: Map<string, PersistedNoteCache> = new Map();
  renderedCacheLoaded = false;
  renderedCacheDirty = false;

  /** Paths whose persisted entry was validated and hydrated into fileCache at
   *  startup. For these, Obsidian's first render already used the cached
   *  citations, so dispatchResult's forced re-render can be skipped. */
  private hydratedPaths: Set<string> = new Set();

  /** Path → contentHash last dispatched to the renderer. Re-dispatching the
   *  same content forces a full markdown re-render for no gain — skip it. */
  private dispatchedHashes: Map<string, string> = new Map();

  /** Bumped whenever any .bib file content changes (watched-bib modify or
   *  reinit). Included in the note hash so a scoped .bib edit invalidates
   *  the persistent render cache even though per-key versions don't exist
   *  for .bib-sourced entries. */
  private bibEpoch = 0;

  // Keys loaded from the .bib file — used to detect cross-source conflicts.
  bibSourceKeys: Set<string> = new Set();
  // Keys present in both .bib and Zotero (Zotero wins; flagged in the UI).
  conflictKeys: Set<string> = new Set();

  /** Prevents concurrent refreshGlobalZBib() calls (both startup and the
   *  CiteSuggest-triggered path). Without this guard, two in-flight refresh
   *  calls can both call updateFuse() for the same newly-added items, pushing
   *  the same entry into fuse._docs twice and producing duplicate suggestions. */
  private _isRefreshingZBib = false;

  /** Set when a Zotero library fetch failed partway, so the full load is
   *  retried once after a delay instead of leaving a partial library in place
   *  until the next restart. */
  private _zoteroRetryScheduled = false;

/** Set while a background "is Zotero back yet?" probe is pending. */
  private _zoteroRecoveryScheduled = false;
  /** Persistent "Zotero isn't running" banner (created lazily). */
  private _zoteroAlert: ZoteroOfflineAlert | null = null;

  /** True while the initial full load (including the whole Zotero library) is
   *  still in progress. While set, a note's own cited keys are fetched on
   *  demand so it can render in seconds instead of waiting for the entire
   *  library; the full load continues in the background and re-renders later. */
  private backendLoading = false;
  /** Citekeys already requested via the on-demand priority fetch, so repeated
   *  renders don't re-query Zotero for the same missing keys. */
  private priorityFetched = new Set<string>();

  /** Maps the stable 8-char Zotero item key (_zoteroKey) to the citekey
   *  currently stored in bibCache for that item. The Zotero item key never
   *  changes; the citekey can be renamed by the user in Zotero/BBT.
   *  Used in mergeZoteroEntry to evict stale citekeys from the cache. The
   *  vault notes themselves are reconciled afterwards by stable key (see
   *  planCitekeyReconcile), so no persistent rename history is kept. */
  private _zoteroKeyToCitekey: Map<string, string> = new Map();

  // Vault-relative paths of bib files to watch for changes.
  private watchedBibPaths: Set<string> = new Set();
  private globalWatchedBibPaths: Set<string> = new Set();
  private scopedWatchedBibPaths: Map<string, Set<string>> = new Map();

  constructor(plugin: ReferenceList) {
    this.plugin = plugin;
    this.initPromise = new PromiseCapability();
    this.fileCache = new SimpleLRU({ max: 10 });
    // Single vault-level listener replaces per-file FSWatchers.
    plugin.registerEvent(
      plugin.app.vault.on('modify', (file) => {
        const p = normalizePath(file.path);
        if (!this.watchedBibPaths.has(p)) return;
        // Reload all global sources (bib first, Zotero on top), rebuild engine.
        const { settings } = plugin;
        this.bibCache.clear();
        this.bibSourceKeys.clear();
        this.conflictKeys.clear();

        const reload = async () => {
          if (settings.bibliographyPaths?.length) await this.loadGlobalBibFiles();
          if (settings.pullFromZotero) await this.loadGlobalZBib(false);
          await this.buildGlobalEngine();
          this.bibEpoch++;
          this.fileCache.clear();
          void plugin.processReferences();
        };
        reload().catch(console.error);
      })
    );
  }

  /** Drop the in-memory render state for a file so the next render (and the
   *  next dispatchResult) is forced to rebuild from the persisted cache or a
   *  fresh render. Called when the file's content changes. */
  invalidateFile(file: TFile) {
    this.fileCache.delete(file);
    this.dispatchedHashes.delete(file.path);
    this.hydratedPaths.delete(file.path);
  }

  destroy() {
    this.fileCache.clear();
    this.watchedBibPaths.clear();
    this.globalWatchedBibPaths.clear();
    this.scopedWatchedBibPaths.clear();
    this.bibSourceKeys.clear();
    this.conflictKeys.clear();
    this.langCache.clear();
    this.styleCache.clear();
    this.bibCache.clear();
    this.fuse = null;
    this.fuseTitle = null;
    this.engine = null;
    this.plugin = null;
  }

  /**
   * Load every configured source into bibCache and build the CSL engine.
   *
   * This is the ONE load routine, used by both startup and `reinit()` (the
   * "Refresh bibliography" button) so the two can't diverge — a divergence is
   * what let a failed first load look identical to a successful empty one.
   *
   * When Zotero is unreachable or returns nothing, the library is NOT treated
   * as loaded: `initPromise` stays pending so note renders keep using the
   * on-demand priority fetch and live search, and we keep retrying with
   * backoff until entries arrive. Nothing else tells the user, so the retry is
   * what makes "open Obsidian, then start Zotero" work without a manual
   * refresh.
   *
   * `onStatus` reports human-readable progress for the caller's Notice.
   */
  async loadAllSources(opts: {
    fromCache?: boolean;
    onStatus?: (message: string) => void;
    /** Retry abandoned after this many consecutive empty/refused attempts. */
    maxRetries?: number;
  } = {}): Promise<void> {
    const { fromCache = false, onStatus } = opts;
    // A cached library loads on the first attempt, so this bound only applies
    // when there is no cache and Zotero is unreachable. Keep it short: rendering
    // must never wait minutes for a live connection, and the background recovery
    // probe keeps trying (doubling 15s → 60s) once it gives up.
    const maxRetries = opts.maxRetries ?? 4;
    const { settings } = this.plugin;
    await this.plugin?.traceStartup?.('bib:load:begin');

    // Fresh load state: renders fall back to the on-demand path until this
    // resolves with data.
    this.initPromise = new PromiseCapability();
    this.beginBackendLoad();
    this.fileCache.clear();

    this.bibCache.clear();
    this.bibSourceKeys.clear();
    this.conflictKeys.clear();
    // A cache-only load does not change rendering, so do NOT bump bibEpoch (it
    // is part of every note's render hash; bumping it forced every note to
    // re-render — i.e. blank then repaint — for a load that changed nothing).
    if (!fromCache) this.bibEpoch++;
    await this.plugin?.traceStartup?.('bib:load:cleared');

    if (settings.bibliographyPaths?.length) {
      onStatus?.('loading bibliography files…');
      await this.loadGlobalBibFiles();
    }

    if (settings.pullFromZotero) {
      const retrying = () => {
        this.buildFuseIndex(); // partial results still improve autocomplete
        onStatus?.(
          'waiting for Zotero to start… retrying (citations will format as soon as it connects)'
        );
      };

      let outcome = { entries: 0, attempted: false, unreachable: false };
      let attempt = 0;
      let loaded = false;
      for (;;) {
        await this.plugin?.traceStartup?.('bib:attempt:start', { attempt });
        onStatus?.(
          attempt === 0
            ? fromCache
              ? 'loading your saved Zotero library…'
              : 'loading your Zotero library from Zotero… (the first run can take a few minutes)'
            : 'waiting for Zotero to start… retrying'
        );
        try {
          outcome = await this.loadGlobalZBib(fromCache);
        } catch (e) {
          debugLog('[sw:bib] library load threw', e);
          outcome = { entries: 0, attempted: true, unreachable: true };
        }
        await this.plugin?.traceStartup?.('bib:attempt:done', {
          entries: outcome.entries,
          unreachable: outcome.unreachable,
          cache: this.bibCache.size,
        });

        // Success: we reached Zotero and it gave us items (or the library is
        // genuinely empty AND we could reach it).
        if (outcome.attempted && (!outcome.unreachable || this.bibCache.size > 0)) {
          loaded = true;
          break;
        }
        if (this.bibCache.size > 0) {
          loaded = true; // partial but usable
          break;
        }
        if (++attempt > maxRetries) {
          debugLog('[sw:bib] giving up retrying the Zotero load after', attempt, 'attempts');
          // The user configured Zotero deliberately, so "not running" is a
          // problem to surface — not a silent state. Say so loudly and keep a
          // Retry affordance; the background probe clears it automatically.
          this.showZoteroOffline();
          // Deliberately NOT `loaded`: the library stays in the loading state,
          // so note renders keep using the on-demand priority fetch + live
          // search instead of waiting on a promise that may never resolve.
          break;
        }
        retrying();
        await new Promise((r) => window.setTimeout(r, Math.min(1000 * attempt, 8_000)));
      }

      if (!loaded) {
        this.scheduleZoteroRecovery();
        return;
      }
    }

    onStatus?.('building the citation engine…');
    await this.plugin?.traceStartup?.('bib:engine:start', { cache: this.bibCache.size });
    await this.buildGlobalEngine();
    await this.plugin?.traceStartup?.('bib:engine:done');
    this.buildFuseIndex();

    // Only now is the library genuinely loaded: release note renders from the
    // on-demand path and force a re-render against the full library.
    this.hideZoteroOffline();
    this.markBackendReady();
    this.initPromise.resolve();
    await this.plugin?.traceStartup?.('bib:load:resolved');

    // Re-render any open note NOW. A note opened while the library was still
    // loading rendered from the partial/empty cache — often leaving citations
    // as raw alias text because the citable item wasn't fetched yet — and
    // `markBackendReady` only clears the cache; without this call nothing
    // re-asks the open views to render, so they stayed unformatted until the
    // plugin was toggled (which rebuilds and re-renders). retryNow /
    // scheduleZoteroRecovery / reinit all already do this; the initial load is
    // the one path that did not.
    void Promise.resolve(this.plugin?.processReferences()).catch(console.error);

    // A citekey renamed in Zotero while Obsidian was closed is not visible as a
    // cache delta (the in-memory item-key map starts empty), so reconcile the
    // vault notes against the freshly-loaded library by stable key instead.
    this.plugin.scheduleCitekeyReconcile();
    // Also review keyed notes once: foreign filenames get the merge prompt, and
    // notes outside the import folder get a one-time move offer. Cheap (metadata
    // cache only) and silent when there is nothing to fix.
    this.plugin.scheduleKeyedNotesReview();
  }

  /**
   * Show the persistent "Zotero isn't running" banner. Idempotent.
   */
  showZoteroOffline() {
    if (!this._zoteroAlert) {
      this._zoteroAlert = new ZoteroOfflineAlert(this.app, () => {
        void this.retryNow();
      });
    }
    this._zoteroAlert.show();
  }

  hideZoteroOffline() {
    this._zoteroAlert?.hide();
  }

  /** Force a full reload of the library (the banner's Retry button, and the
   *  manual "Refresh bibliography" path). */
  async retryNow(): Promise<void> {
    await this.loadAllSources({ fromCache: false, maxRetries: 2 });
    this.fileCache.clear();
    void this.plugin?.processReferences();
  }

  /**
   * Background recovery after the retry budget was exhausted: keep probing
   * cheaply until Zotero answers, then finish the load for real.
   *
   * This is what makes "open Obsidian with Zotero closed, then start Zotero"
   * work on its own — previously the only way to recover was the user noticing
   * and clicking "Refresh bibliography".
   */
  private scheduleZoteroRecovery(delayMs = 15_000) {
    if (this._zoteroRecoveryScheduled) return;
    this._zoteroRecoveryScheduled = true;
    debugLog('[sw:bib] scheduling Zotero recovery probe');
    window.setTimeout(() => {
      void this.probeZoteroRecovery(delayMs);
    }, delayMs);
  }

  /**
   * One recovery attempt: if Zotero has come back, finish the library load.
   * Reschedules itself with a doubled delay while Zotero stays unavailable.
   */
  private async probeZoteroRecovery(delayMs: number): Promise<void> {
    this._zoteroRecoveryScheduled = false;
    if (!this.plugin) return;
    // Still loading (e.g. the user already hit Refresh) — nothing to do.
    if (!this.backendLoading) return;
    try {
      const running = await this.isZoteroAvailable();
      if (!running) {
        this.scheduleZoteroRecovery(Math.min(delayMs * 2, 60_000));
        return;
      }
      debugLog('[sw:bib] Zotero is back — completing the library load');
      await this.loadAllSources({ fromCache: false });
      this.fileCache.clear();
      void this.plugin.processReferences();
    } catch (e) {
      debugLog('[sw:bib] Zotero recovery probe failed', e);
      this.scheduleZoteroRecovery(Math.min(delayMs * 2, 60_000));
    }
  }

  async reinit(clearBibData: boolean) {
    if (!this.plugin) return;
    if (!clearBibData) {
      // Just rebuild the engine over what's already loaded.
      this.initPromise = new PromiseCapability();
      this.fileCache.clear();
      // The render inputs (style/lang) changed, so a re-render is NOT the same
      // content as before — even for an unchanged note the output differs. Clear
      // the per-path dispatch hashes or `dispatchResult` sees a match and skips
      // re-dispatching, leaving the open view showing the OLD style.
      this.dispatchedHashes.clear();
      await this.buildGlobalEngine();
      this.initPromise.resolve();
      // Re-render the open views NOW so the new style is visible immediately
      // (without this it only took effect after a reload, e.g. toggling the
      // plugin).
      void this.plugin.processReferences().catch(console.error);
      return;
    }
    await this.loadAllSources({ fromCache: false });
  }

  // Build the Fuse indexes from the current bibCache without touching the CSL
  // engine. Called after all data sources have loaded so that autocomplete
  // is available before the (slower) citeproc engine compilation finishes.
  buildFuseIndex() {
    this.setFuse(Array.from(this.bibCache.values()));
  }

  /**
   * Per-entry normalised search fields, so a keystroke does not re-normalise
   * every title, author and (especially) abstract. Keyed by the entry OBJECT:
   * a rebuilt library hands over new objects and the old cache is dropped.
   */
  private hayCache = new WeakMap<
    object,
    { core: string; abstract: string; venue: string }
  >();

  setFuse(data: PartialCSLEntry[] = []) {
    // Size the matcher's word caches to hold this library and drop the old
    // haystacks (the entry objects may have changed). Capped so a pathological
    // library cannot grow the cache without bound.
    setWordCacheLimit(Math.min(60000, data.length * 4 + 2000));
    this.hayCache = new WeakMap();
    if (!this.fuse) {
      this.fuse = new Fuse(data, fuseSettings);
    } else {
      this.fuse.setCollection(data);
    }
    if (!this.fuseTitle) {
      this.fuseTitle = new Fuse(data, fuseTitleSettings);
    } else {
      this.fuseTitle.setCollection(data);
    }
    if (!this.fuseAbstract) {
      this.fuseAbstract = new Fuse(data, fuseAbstractSettings);
    } else {
      this.fuseAbstract.setCollection(data);
    }
  }

  /**
   * The entry's searchable text, normalised once and reused across keystrokes.
   * Re-normalising every abstract on every search was the bulk of the `@@`
   * keystroke cost; the pieces are joined per tier only when the hay is needed.
   */
  private searchHay(
    entry: PartialCSLEntry,
    includeAbstract: boolean,
    includeVenue: boolean
  ): string {
    let parts = this.hayCache.get(entry);
    if (!parts) {
      parts = {
        // The CITEKEY is part of the searchable text: the `@` tier must find a
        // literal citekey prefix (`smithMemory202`), and the cheap pre-filter
        // is what admits a candidate before the scorer runs. Without the key
        // here, a query that matches only the citekey was dropped before the
        // scorer's citekey logic could see it.
        core: normTerm(
          `${entry.id ?? ''} \u0001 ${entry.title ?? ''} \u0001 ${authorTextOf(entry)}`
        ),
        abstract: normTerm((entry as { abstract?: string }).abstract ?? ''),
        venue: normTerm(venueTextOf(entry)),
      };
      this.hayCache.set(entry, parts);
    }
    let hay = parts.core;
    if (includeAbstract) hay += ' \u0001 ' + parts.abstract;
    if (includeVenue) hay += ' \u0001 ' + parts.venue;
    return hay;
  }

  /**
   * Search one tier for a query.
   *
   * Returns the ranked page AND the total number of matches, so the caller can
   * show an honest count: "20 of 137" when the list is truncated, rather than
   * an ambiguous "20" that reads like "20 found". The total is free — it is the
   * scored list before the page is sliced.
   */
  searchTier(
    tier: 'title' | 'abstract',
    query: string,
    limit: number,
    offset = 0
  ): {
    entries: Array<{ entry: PartialCSLEntry; terms: string[] }>;
    total: number;
  } {
    const fuse = this.fuseForTier(tier);
    if (!fuse) return { entries: [], total: 0 };
    if (!isSearchableQuery(query)) return { entries: [], total: 0 };
    const includeAbstract = tier === 'abstract';
    // Publication fields are an `@@` reach only; see venueTextOf().
    const includeVenue = includeAbstract;

    // Fuse is consulted only to SUGGEST spellings for the query's own terms —
    // never as a filter. The scorer decides membership from the entry's text,
    // so nothing the entry plainly contains can be dropped for scoring poorly.

    const scored = new Map<string, number>();
    const ranked = new Map<string, PartialCSLEntry>();
    /** The interpretation terms that matched each entry (for excerpts). */
    const matchedTerms = new Map<string, string[]>();

    const atoms = queryAtoms(query);

    // A query containing a QUOTED term is matched LITERALLY, which the scorer
    // handles itself — but the interpretation machinery strips the quotes
    // (`queryTerms` drops punctuation), so its re-joined terms lose the
    // literal signal. Score the RAW query once, up front, and use that result
    // when it is a literal query; interpretations are for unquoted queries.
    const hasQuote = /["']/.test(query);

    for (const entry of this.bibCache.values()) {
      const hit = this.scoreForTier(
        entry,
        atoms,
        query,
        hasQuote,
        includeAbstract,
        includeVenue
      );
      if (!hit) continue;
      scored.set(entry.id, hit.value);
      ranked.set(entry.id, entry);
      matchedTerms.set(entry.id, hit.terms);
    }

    return this.finishTier(scored, ranked, matchedTerms, limit, offset);
  }

  /**
   * The same search, but yielding between chunks of entries and stopping early
   * when `cancel()` turns true. The popup and the Add-Notes dialogue use this so
   * a large library scan never blocks a keystroke: the caller abandons the scan
   * the moment a newer query arrives.
   */
  async searchTierAsync(
    tier: 'title' | 'abstract',
    query: string,
    limit: number,
    offset = 0,
    cancel?: () => boolean
  ): Promise<TierSearchResult> {
    const fuse = this.fuseForTier(tier);
    if (!fuse) return { entries: [], total: 0 };
    if (!isSearchableQuery(query)) return { entries: [], total: 0 };
    const includeAbstract = tier === 'abstract';
    const includeVenue = includeAbstract;
    const scored = new Map<string, number>();
    const ranked = new Map<string, PartialCSLEntry>();
    const matchedTerms = new Map<string, string[]>();
    const atoms = queryAtoms(query);
    const hasQuote = /["']/.test(query);

    let n = 0;
    for (const entry of this.bibCache.values()) {
      if (cancel?.()) return { entries: [], total: 0, cancelled: true };
      const hit = this.scoreForTier(
        entry,
        atoms,
        query,
        hasQuote,
        includeAbstract,
        includeVenue
      );
      if (hit) {
        scored.set(entry.id, hit.value);
        ranked.set(entry.id, entry);
        matchedTerms.set(entry.id, hit.terms);
      }
      // Yield every CHUNK entries. Sized so one slice stays well under a frame
      // on the abstract tier (~8 ms at 400 for a 9k library).
      if (++n % 400 === 0) await new Promise<void>((r) => window.setTimeout(r, 0));
    }
    if (cancel?.()) return { entries: [], total: 0, cancelled: true };
    return this.finishTier(scored, ranked, matchedTerms, limit, offset);
  }

  /**
   * Score ONE entry for a tier, or null when it cannot match. Membership is
   * defined here once, shared by the sync and chunked loops.
   */
  private scoreForTier(
    entry: PartialCSLEntry,
    atoms: ReturnType<typeof queryAtoms>,
    query: string,
    hasQuote: boolean,
    includeAbstract: boolean,
    includeVenue: boolean
  ): { value: number; terms: string[] } | null {
    // Cheap necessary condition: every query atom must occur in the entry's
    // searched text as a SUBSTRING (case/diacritic-insensitive) before the
    // scorer runs. Every real match IS a substring of some field, so this can
    // only drop entries the scorer would reject. The haystack is normalised
    // once per entry and cached (see `searchHay`).
    const hay = this.searchHay(entry, includeAbstract, includeVenue);
    for (const a of atoms) {
      if (hay.includes(a.text)) continue;
      // A hyphenated term may be present only in its JOINED spelling.
      if (a.hyphenated && hay.includes(a.text.replace(/-/g, ''))) continue;
      // The field may hold the OTHER spelling of a variant pair — as a whole
      // word OR as the stem of a longer word (`color`/`colourful`, including
      // e-dropped inflections like `analyse`/`analysing`). The scorer accepts
      // them, so the pre-filter must admit them rather than reject first.
      if (spellingPrefixes(a.text).some((v) => hay.includes(v))) continue;
      // Otherwise no field contains this term in any spelling: no match.
      return null;
    }

    const target = {
      citekey: entry.id ?? null,
      title: entry.title ?? null,
      authorText: authorTextOf(entry),
      abstract: (entry as { abstract?: string }).abstract ?? null,
      venueText: venueTextOf(entry),
    };

    // A literal CITEKEY match wins outright (exact / leading prefix / terms in
    // order). The pre-filter above already admits entries whose citekey holds
    // the query, so this is what makes `@authorTitle20` find the key directly.
    const ck = citekeyMatch(entry.id ?? '', query);
    if (ck) return { value: ck.value, terms: queryTerms(query) };

    // A quoted query is matched LITERALLY. The interpretation machinery strips
    // the quotes, so its re-joined terms lose the literal signal — score the
    // RAW query once and use that result.
    if (hasQuote) {
      const s = scoreEntry(target, query, { includeAbstract, includeVenue });
      return passesCoverage(s) ? { value: s.value, terms: s.matchedTerms } : null;
    }

    // NO FUSE GATE HERE. Fuse supplies RECALL only; using its hits as a filter
    // silently dropped entries that plainly contain the terms. The scorer alone
    // decides membership, from the entry's own text, so what is considered and
    // what is ranked can never disagree.
    let best = Number.POSITIVE_INFINITY;
    let bestTerms: string[] = [];
    for (const interp of interpretationsFor(target, query, {
      includeAbstract,
      includeVenue,
    })) {
      const s = scoreEntry(target, interp.terms.join(' '), {
        includeAbstract,
        includeVenue,
      });
      if (!passesCoverage(s)) continue;
      const value = s.value + interp.penalty;
      if (value < best) {
        best = value;
        // The terms the SCORER actually matched: a joined query may split
        // further, and callers that explain the match must use those words.
        bestTerms = s.matchedTerms.length > 0 ? s.matchedTerms : interp.terms;
      }
    }
    return Number.isFinite(best) ? { value: best, terms: bestTerms } : null;
  }

  /** Sort the scored entries and slice the requested page. */
  private finishTier(
    scored: Map<string, number>,
    ranked: Map<string, PartialCSLEntry>,
    matchedTerms: Map<string, string[]>,
    limit: number,
    offset: number
  ): TierSearchResult {
    const ordered = [...scored.entries()].sort((a, b) => a[1] - b[1]);
    return {
      entries: ordered
        .slice(Math.max(0, offset), Math.max(0, offset) + limit)
        .map(([id]) => ({
          entry: ranked.get(id),
          terms: matchedTerms.get(id) ?? [],
        }))
        .filter((r) => !!r.entry),
      total: ordered.length,
    };
  }

  /**
   * The Fuse index for a given tier: `@` searches citekey, title + creators; `@@`
   * additionally searches the abstract and venue (weighted lowest).
   * above, which is citekey-biased.
   */
  fuseForTier(tier: 'title' | 'abstract'): Fuse<PartialCSLEntry> | null {
    return (tier === 'abstract' ? this.fuseAbstract : this.fuseTitle) ?? null;
  }

  updateFuse(_data?: Map<string, PartialCSLEntry>) {
    // Always rebuild from bibCache rather than doing incremental remove+add.
    // Incremental updates are susceptible to race conditions: if two concurrent
    // refreshGlobalZBib() calls both reach updateFuse() before either has
    // finished removing the old entries, fuse.add() can be called twice for the
    // same entry, inserting a duplicate into fuse._docs. searchCitekeyFirst()
    // iterates _docs directly (Tiers 1–2), so any duplicate surfaces immediately
    // as a doubled suggestion. A full rebuild from the Map-keyed bibCache is
    // always duplicate-free and only marginally slower for a typical library.
    if (!this.fuse) return;
    this.setFuse(Array.from(this.bibCache.values()));
  }

  async loadScopedEngine(settings: ScopedSettings) {
    if (!settings) return this;

    const pluginSettings = this.plugin.settings;
    let style =
      pluginSettings.cslStyleURL ??
      DEFAULT_CSL_STYLE;
    let lang = pluginSettings.cslLang ?? 'en-US';
    let bibCache = this.bibCache;
    let fuse = this.fuse;
    let langs = [settings.lang];

    if (settings.style) {
      // A bare Zotero style name (no slash / .csl / URL) is resolved against
      // the Zotero styles folder; paths and URLs pass through untouched.
      let resolvedStyle = settings.style;
      const looksBare =
        !/[\\/]/.test(resolvedStyle) &&
        !/^https?:/i.test(resolvedStyle) &&
        !/\.csl$/i.test(resolvedStyle);
      if (looksBare) {
        resolvedStyle =
          resolveZoteroStylePath(
            resolvedStyle,
            this.plugin.settings.zoteroDataDir
          ) ?? resolvedStyle;
      }
      try {
        const isURL = /^http/.test(resolvedStyle);
        const styleObj = isURL
          ? { id: resolvedStyle }
          : { id: resolvedStyle, explicitPath: resolvedStyle };
        const styles = await this.loadStyles([styleObj]);
        for (const styleStr of styles) {
          langs = extractRawLocales(styleStr, settings.lang);
        }
        style = resolvedStyle;
      } catch (e) {
        console.error(e);
        this.plugin.view?.setMessage((e as Error).message);
        return this;
      }
    }

    if (settings.lang) {
      try {
        await this.loadLangs(langs);
        lang = settings.lang;
      } catch (e) {
        console.error(e);
        this.plugin.view?.setMessage((e as Error).message);
        return this;
      }
    }

    if (settings.bibliography?.length) {
      try {
        const bib = await bibPathsToCSL(
          settings.bibliography,
          this.plugin.settings.pathToPandoc
        );
        bibCache = new Map();

        for (const entry of bib) {
          bibCache.set(entry.id, entry);
        }

        fuse = new Fuse(bib, fuseSettings);
      } catch (e) {
        console.error(e);
        throw e;
      }
    }

    try {
      const engine = this.buildEngine(
        lang,
        this.langCache,
        style,
        this.styleCache,
        bibCache
      );

      return {
        bibCache,
        fuse,
        engine,
      };
    } catch (e) {
      console.error(e);
      return this;
    }
  }

  // Load all configured .bib files into bibCache tagged as 'bib'.
  // Does not build the CSL engine — call buildGlobalEngine() after all sources load.
  //
  // Parse cache: results are stored in .scholar-weft/bib-parsed.json as an array of
  // per-file entries keyed by (path + mtime + size + pandocPath). On startup,
  // an unchanged file loads from JSON in ~5ms instead of running bibtex-parser.
  // Absolute paths outside the vault are always re-parsed (no stat available).
  async loadGlobalBibFiles() {
    const { settings } = this.plugin;
    const paths = settings.bibliographyPaths ?? [];
    if (!paths.length) return;

    const CACHE_DIR = normalizePath(SW_CACHE_DIR);
    const BIB_CACHE_PATH = normalizePath(`${CACHE_DIR}/bib-parsed.json`);
    const pandoc = settings.pathToPandoc ?? '';

    // Load existing cache file once up-front.
    const cacheMap = new Map<string, { mtime: number; size: number; pandoc: string; entries: PartialCSLEntry[] }>();
    try {
      if (await this.app.vault.adapter.exists(BIB_CACHE_PATH)) {
        const raw = JSON.parse(
          await this.app.vault.adapter.read(BIB_CACHE_PATH)
        ) as Array<{
          path: string;
          mtime: number;
          size: number;
          pandoc: string;
          entries: PartialCSLEntry[];
        }>;
        if (Array.isArray(raw)) {
          for (const entry of raw) cacheMap.set(entry.path, entry);
        }
      }
    } catch {
      // Corrupt or missing cache — start fresh.
    }

    let cacheModified = false;
    let settingsModified = false;

    for (let i = 0; i < paths.length; i++) {
      const rawPath = paths[i];
      if (!rawPath?.trim()) continue;

      let resolved: string;
      try {
        resolved = await getBibPath(rawPath);
      } catch (e) {
        console.error(`scholar-weft: cannot resolve .bib path "${rawPath}":`, e);
        continue;
      }

      // Persist normalised path back to settings if it changed.
      if (resolved !== rawPath) {
        debugLog(`scholar-weft: normalised bib path "${rawPath}" → "${resolved}"`);
        settings.bibliographyPaths[i] = resolved;
        settingsModified = true;
      }

      let bib: PartialCSLEntry[] | null = null;

      if (!isAbsolutePath(resolved)) {
        try {
          const stat = await this.app.vault.adapter.stat(normalizePath(resolved));
          const cached = cacheMap.get(resolved);
          if (stat && cached &&
              cached.mtime === stat.mtime &&
              cached.size === stat.size &&
              cached.pandoc === pandoc) {
            bib = cached.entries;
            debugLog(`[sw:bib] parse cache hit for "${resolved}" — ${bib.length} entries`);
          }
        } catch {
          // Fall through to full parse.
        }
      }

      if (!bib) {
        try {
          bib = await bibToCSL(resolved, settings.pathToPandoc);
          debugLog(`[sw:bib] parsed "${resolved}" — ${bib?.length ?? 0} entries`);
        } catch (e) {
          console.error(`scholar-weft: failed to load "${resolved}":`, e);
          continue;
        }

        if (!isAbsolutePath(resolved)) {
          try {
            const stat = await this.app.vault.adapter.stat(normalizePath(resolved));
            if (stat) {
              cacheMap.set(resolved, { mtime: stat.mtime, size: stat.size, pandoc, entries: bib });
              cacheModified = true;
            }
          } catch {
            // Cache write failure is non-fatal.
          }
        }
      }

      // Register for change watching (vault-relative paths only).
      if (!isAbsolutePath(resolved)) {
        this.globalWatchedBibPaths.add(normalizePath(resolved));
      }

      for (const entry of bib) {
        this.bibCache.set(entry.id, { ...entry, _source: 'bib' });
        this.bibSourceKeys.add(entry.id);
      }
    }

    this.rebuildWatchedBibPaths();

    // Flush updated cache to disk.
    if (cacheModified) {
      try {
        if (!(await this.app.vault.adapter.exists(CACHE_DIR))) {
          await this.app.vault.adapter.mkdir(CACHE_DIR);
        }
        await this.app.vault.adapter.write(BIB_CACHE_PATH, JSON.stringify([...cacheMap.values()]));
      } catch {
        // Cache write failure is non-fatal.
      }
    }

    if (settingsModified) void this.plugin.saveSettings();
    debugLog('[sw:bib] bibCache now has', this.bibCache.size, 'entries after .bib load');
  }

  getZoteroAdapter(): ZoteroAdapter {
    // `plugin` is null before init and briefly during a re-init/teardown (e.g.
    // a settings save triggers refreshGlobalZBib → refreshOnAppRefocus →
    // processReferences while the plugin is being re-created). Fall back to the
    // defaults so a fire-and-forget caller can never throw on a null plugin.
    const settings = this.plugin?.settings;
    const port = settings?.zoteroPort ?? DEFAULT_ZOTERO_PORT;
    return settings?.useNativeZoteroAPI
      ? new NativeAdapter(port)
      : new BBTAdapter(port);
  }

  async isZoteroAvailable(): Promise<boolean> {
    return this.getZoteroAdapter().isRunning();
  }

  /** Called at the start of the initial load so note renders know the full
   *  library isn't ready yet and should use the on-demand priority fetch. */
  beginBackendLoad() {
    this.backendLoading = true;
  }

  /** Called once the initial full load has finished; from then on note renders
   *  wait for (the already-resolved) initPromise as before. Any scoped engine
   *  compiled from the partial bibCache is dropped so notes rebuild against the
   *  full library. */
  markBackendReady() {
    this.backendLoading = false;
    this.fileCache.clear();
    // The render inputs (the full library) changed, so an unchanged note's
    // output differs from the partial-load render. Clear the per-path dispatch
    // hashes or `dispatchResult` sees a match and skips re-dispatching, leaving
    // the open view showing the partial/raw render.
    this.dispatchedHashes.clear();
  }

  get isBackendLoading(): boolean {
    return this.backendLoading;
  }

  /**
   * Cold-start fast path. While the full library is still loading, fetch just
   * the citekeys a note needs so it can render immediately instead of waiting
   * minutes. Best-effort: failures are swallowed (the full load will fill the
   * gaps). Also makes sure the default style + locale are cached so
   * `loadScopedEngine` can compile an engine from the partial bibCache.
   */
  async ensureKeysForRender(keys: string[]): Promise<void> {
    if (!this.backendLoading) return;

    const fresh = keys.filter(
      (k) => k && !this.bibCache.has(k) && !this.priorityFetched.has(k)
    );
    if (fresh.length && this.plugin.settings.pullFromZotero) {
      fresh.forEach((k) => this.priorityFetched.add(k));
      try {
        await this.fetchCSLForKeys(fresh);
      } catch (e) {
        debugLog('[sw:bib] priority fetch failed', e);
      }
    }

    await this.ensureDefaultStyleAndLang();

    // getScopedSettings() returns null for notes without frontmatter, in which
    // case getReferenceList() falls back to this.engine — so make sure a global
    // engine exists (built from the partial bibCache) before returning.
    if (!this.engine) {
      try {
        await this.buildGlobalEngine();
      } catch (e) {
        debugLog('[sw:bib] priority engine build failed', e);
      }
    }
  }

  /** Fetch CSL entries for specific citekeys from every configured group and
   *  merge them into bibCache (Zotero priority rules apply). */
  private async fetchCSLForKeys(keys: string[]): Promise<void> {
    const adapter = this.getZoteroAdapter();
    const groups = this.plugin.settings.zoteroGroups ?? [];
    const targets = groups.length ? groups : [{ id: 1 }];
    for (const group of targets) {
      const entries = await adapter.getCSLEntriesForCiteKeys(keys, group.id);
      for (const entry of entries) {
        if (entry?.id) this.mergeZoteroEntry({ ...entry, groupID: group.id });
      }
    }
  }

  /** Ensure the configured default style and locale are in the caches so a
   *  scoped engine can be compiled before buildGlobalEngine() has run. */
  private async ensureDefaultStyleAndLang(): Promise<void> {
    const { settings } = this.plugin;
    const style =
      settings.cslStylePath || settings.cslStyleURL || DEFAULT_CSL_STYLE;
    const lang = settings.cslLang || 'en-US';
    if (this.styleCache.has(style) && this.langCache.has(lang)) return;
    try {
      await this.getLangAndStyle(lang, {
        id: style,
        explicitPath: settings.cslStylePath,
      });
    } catch (e) {
      debugLog('[sw:bib] priority style/lang load failed', e);
    }
  }

  async loadAndRefreshGlobalZBib() {
    await this.loadGlobalZBib(true);
    // refreshGlobalZBib runs after engine is built by the caller
  }

  // Merge Zotero entries into bibCache (Zotero wins on conflicts with .bib).
  // Within Zotero, keeps the most recently modified entry when a citationKey
  // appears in multiple groups. Does not build the CSL engine.
  /**
   * Load every configured Zotero group into bibCache.
   *
   * Returns how the load went so callers can tell "fetched the library" from
   * "couldn't reach Zotero". The distinction matters: an unreachable Zotero
   * used to look identical to an empty library, so the plugin declared itself
   * ready with 0 entries and never retried — citations then stayed unformatted
   * until the user manually hit "Refresh bibliography".
   */
  async loadGlobalZBib(fromCache?: boolean): Promise<ZoteroLoadOutcome> {
    const { settings } = this.plugin;
    // Remember group names so a library folder keeps its name even if the group
    // is later missing from settings (used by literatureNoteFolderFor).
    for (const g of settings.zoteroGroups ?? []) {
      rememberLibraryName(g.id, g.name);
    }
    debugLog('[sw:bib] loadGlobalZBib, fromCache=', fromCache, 'zoteroGroups=', JSON.stringify(settings.zoteroGroups), 'pullFromZotero=', settings.pullFromZotero);
    if (!settings.zoteroGroups?.length) {
      debugLog('[sw:bib] no zoteroGroups configured — skipping Zotero load');
      return { entries: 0, attempted: false, unreachable: false };
    }

    const adapter = this.getZoteroAdapter();
    debugLog('[sw:bib] using adapter:', (adapter as { constructor?: { name?: string } }).constructor?.name ?? typeof adapter);

    // Is Zotero actually up? Checked once up front so "unreachable" is reported
    // honestly rather than inferred from an empty result.
    let unreachable = false;
    await this.plugin?.traceStartup?.('bib:isRunning:start');
    try {
      unreachable = !(await adapter.isRunning());
    } catch {
      unreachable = true;
    }
    await this.plugin?.traceStartup?.('bib:isRunning:done', { unreachable });

    let failed = false;
    let entries = 0;
    for (const group of settings.zoteroGroups) {
      try {
        debugLog('[sw:bib] fetching group', group.id, group.name);
        await this.plugin?.traceStartup?.('bib:getBib:start', { gid: group.id, fromCache });
        const res = await adapter.getBib('', group.id, fromCache);
        await this.plugin?.traceStartup?.('bib:getBib:done', { gid: group.id, entries: res.list?.length ?? null });
        debugLog('[sw:bib] group', group.id, 'returned', res.list?.length ?? 'null', 'entries');
        if (!res.list?.length) continue;

        if (!fromCache) {
          group.lastUpdate = Date.now();
          group.libraryVersion = res.version;
        }

        for (const entry of res.list) {
          this.mergeZoteroEntry(entry);
        }
        entries += res.list.length;
        await this.plugin?.traceStartup?.('bib:merge:done', { gid: group.id, entries: res.list.length, cache: this.bibCache.size });
      } catch (e) {
        failed = true;
        console.error('scholar-weft: Zotero load failed:', e);
      }
    }

    debugLog('[sw:bib] bibCache now has', this.bibCache.size, 'entries after Zotero load');
    void this.plugin.saveSettings();

    // A failed group leaves the library partial, and the Fuse index built from
    // it is treated as complete — so a key that arrived later in the fetch can
    // seem to be missing until the next restart. Retry the whole load once
    // after a short delay so it recovers on its own.
    if (failed && !fromCache && !this._zoteroRetryScheduled) {
      this._zoteroRetryScheduled = true;
      debugLog('[sw:bib] Zotero load incomplete — scheduling a retry');
      window.setTimeout(() => {
        this._zoteroRetryScheduled = false;
        if (!this.plugin) return;
        this.loadGlobalZBib(false)
          .then(() => this.buildGlobalEngine())
          .then(() => {
            this.fileCache.clear();
            void this.plugin.processReferences();
          })
          .catch(console.error);
      }, 60_000);
    }

    return { entries, attempted: true, unreachable: unreachable || failed };
  }

  // Merge a single Zotero entry into bibCache with full priority + dedup logic.
  private mergeZoteroEntry(entry: PartialCSLEntry) {
    // ── Stale-citekey eviction ────────────────────────────────────────────────
    // The Zotero item key (_zoteroKey) never changes when the user renames the
    // citekey in Zotero/BBT, so if we've seen this item before under a
    // DIFFERENT citekey the old key is stale — drop it so it can no longer be
    // cited or found. The vault notes that still carry the old key are
    // reconciled by stable `zotero-key` later (see planCitekeyReconcile); no
    // persistent rename history is needed for that.
    if (entry._zoteroKey) {
      const oldCitekey = this._zoteroKeyToCitekey.get(entry._zoteroKey);
      if (oldCitekey && oldCitekey !== entry.id) {
        this.bibCache.delete(oldCitekey);
        this.bibSourceKeys.delete(oldCitekey);
        this.conflictKeys.delete(oldCitekey);
      }
      this._zoteroKeyToCitekey.set(entry._zoteroKey, entry.id);
    }

    const existing = this.bibCache.get(entry.id);
    const tagged = { ...entry, _source: 'zotero' as const };

    // A library that is DISABLED must never contribute entries. The load paths
    // clear bibCache, but a stale delta/priority fetch could still arrive for a
    // group the user just turned off, and the fuse indexes are rebuilt from
    // bibCache — so guard here too.
    const gid = (tagged as { groupID?: number }).groupID ?? 1;
    const enabled = new Set(
      (this.plugin?.settings.zoteroGroups ?? []).map((g) => g.id)
    );
    if (enabled.size > 0 && !enabled.has(gid)) return;

    if (existing?._source === 'zotero') {
      // Cross-group duplicate of the SAME citekey (e.g. the user copied an item
      // to a shared library, and Better BibTeX gives both copies the same key).
      // The PERSONAL library is the source of truth, so it wins over a group;
      // otherwise keep whichever was modified more recently.
      const existingIsMyLibrary = ((existing as { groupID?: number }).groupID ?? 1) === 1;
      const incomingIsMyLibrary = ((tagged as { groupID?: number }).groupID ?? 1) === 1;
      if (existingIsMyLibrary !== incomingIsMyLibrary) {
        if (incomingIsMyLibrary) this.bibCache.set(entry.id, tagged);
        return;
      }
      if ((tagged._dateModified ?? '') > (existing._dateModified ?? '')) {
        this.bibCache.set(entry.id, tagged);
      }
      return;
    }

    if (existing?._source === 'bib') {
      // Key exists in both sources — flag it, Zotero wins.
      this.conflictKeys.add(entry.id);
    }

    this.bibCache.set(entry.id, tagged);
  }

  /**
   * Remove Zotero-TRASH items from the in-memory library. `/items` excludes
   * trash, so a trashed item is never in a refresh delta and would otherwise
   * stay in `bibCache` — and so in the 0-character suggestion list — forever.
   * Native API only. Returns the number removed.
   */
  async pruneTrashedNative(): Promise<number> {
    const { settings } = this.plugin;
    if (settings.useNativeZoteroAPI === false) return 0;
    const port = settings.zoteroPort ?? DEFAULT_ZOTERO_PORT;
    const trashed = new Set<string>();
    for (const group of settings.zoteroGroups ?? []) {
      try {
        const keys = await fetchTrashedItemKeysNative(port, group.id);
        for (const key of keys) trashed.add(key);
      } catch {
        /* best effort */
      }
    }
    if (!trashed.size) return 0;
    let removed = 0;
    for (const [id, entry] of [...this.bibCache]) {
      const zk = (entry as { _zoteroKey?: string })._zoteroKey;
      if (typeof zk === 'string' && trashed.has(zk)) {
        this.bibCache.delete(id);
        removed++;
      }
    }
    return removed;
  }

  async refreshGlobalZBib(opts: { forceFull?: boolean } = {}): Promise<boolean> {
    // Guard against concurrent executions. CiteSuggest calls this on every @
    // keystroke (rate-limited to 30 s) AND main.ts fires it unawaited at
    // startup — without the guard both can be in flight simultaneously,
    // causing duplicate fuse._docs entries and doubled suggestions.
    if (this._isRefreshingZBib) return false;
    this._isRefreshingZBib = true;

    try {
      const { settings } = this.plugin;
      if (!settings.zoteroGroups?.length) return false;

      const adapter = this.getZoteroAdapter();
      const modifiedEntries: Map<string, PartialCSLEntry> = new Map();
      const renamed = new Map<string, string>();
      let fullRebuilt = false;

      for (const group of settings.zoteroGroups) {
        try {
          const res = await adapter.refreshBib(
            '',
            group.id,
            opts.forceFull ? 0 : (group.libraryVersion ?? 0),
            group.lastUpdate
          );

          if (!res) continue;
          if (res.list?.length) group.lastUpdate = Date.now();
          // Advance the watermark, or the SAME items are reported as changed on
          // EVERY refresh (a frozen `since` re-fetches the same delta).
          if (typeof res.version === 'number' && res.version > 0) {
            group.libraryVersion = res.version;
          }
          if (res.renamed?.size) {
            for (const [oldId, newId] of res.renamed) renamed.set(oldId, newId);
          }

          if (res.full && res.list) {
            fullRebuilt = true;
            // FULL rebuild (background fetch, then swap): replace THIS group's
            // entries so a permanently deleted item is finally dropped. The swap
            // is a synchronous rebuild of the map, so consumers never see a gap.
            for (const [id, e] of [...this.bibCache]) {
              if ((e as { groupID?: number }).groupID === group.id) {
                this.bibCache.delete(id);
              }
            }
            for (const e of res.list) {
              this.mergeZoteroEntry(e);
              const merged = this.bibCache.get(e.id);
              if (merged) modifiedEntries.set(e.id, merged);
            }
          } else {
            for (const [k, v] of res.modified.entries()) {
              this.mergeZoteroEntry(v);
              modifiedEntries.set(k, this.bibCache.get(k));
            }
          }
        } catch (e) {
          console.error('scholar-weft: Zotero refresh failed:', e);
        }
      }

      // Items in the Zotero trash never appear in a delta; prune them so a
      // trashed item cannot linger in the cache (native path only).
      if (settings.useNativeZoteroAPI !== false) {
        try {
          await this.pruneTrashedNative();
        } catch (e) {
          console.warn('[sw] trash prune failed:', e);
        }
      }

      // A new Zotero item should appear immediately in the `related` property
      // of its creators' author pages, even before a literature note exists.
      if (modifiedEntries.size) {
        this.plugin.refreshAuthorPagesForEntries(modifiedEntries.values());
      }

      // Persist citekey renames detected by THIS diff (old cache vs fresh
      // fetch, matched by `_zoteroKey`). The cache is overwritten below, so this
      // is the last moment the old key exists for a cite-only key; the pending
      // record lets the vault rewrite survive a decline, deferral, or restart.
      if (renamed.size) await this.recordPendingCitekeyRenames(renamed);

      // Reconcile the search caches with the refreshed library NOW, so search
      // never has to vet: remap renamed citekeys, drop ones that no longer
      // resolve. Done once per refresh, not per keystroke.
      if (this.bibCache.size > 0) this.reconcileRecentKeys(renamed);

      // Auto note-update: the changed METADATA citekeys are `modifiedEntries`;
      // annotation/attachment changes come from the child delta (they never
      // appear in the metadata delta). Skipped after a FULL rebuild, where every
      // item is "modified" and nothing actually changed.
      if (
        settings.useNativeZoteroAPI !== false &&
        settings.autoUpdateNotes !== false &&
        !fullRebuilt &&
        this.syncState
      ) {
        try {
          const changed = await this.collectAutoUpdateCitekeys();
          for (const k of modifiedEntries.keys()) changed.add(k);
          if (changed.size) this.plugin.scheduleAutoUpdate(changed);
        } catch (e) {
          console.warn('[sw] auto-update scan failed:', e);
        }
      }

      // Collections can be added, renamed or DELETED in Zotero between
      // refreshes, and the item delta never reports a collection change — so
      // drop the cached index here and let the next reader rebuild it (an
      // "Ensure…" style refresh, not a fetch on this path).
      this.invalidateCollectionsIndex();

      // File group-library notes under their library folder. Cheap (a folder
      // listing + a metadata scan) and idempotent, so running it each refresh
      // means a library RENAME in Zotero is picked up without a manual command.
      try {
        await this.plugin.offerGroupNoteMove();
      } catch (e) {
        console.warn('[sw] group-note filing failed:', e);
      }

      void this.plugin.saveSettings();
      this.updateFuse(modifiedEntries);
      this.fileCache.clear();
      void this.plugin.processReferences();

      // Reconcile the vault's literature notes against the refreshed library,
      // matching each note to its item by stable `zotero-key`.
      this.plugin.scheduleCitekeyReconcile();
      return modifiedEntries.size > 0 || fullRebuilt;
    } finally {
      this._isRefreshingZBib = false;
    }
  }

  // ── Vault citekey-rename utilities ─────────────────────────────────────────

  /**
   * Scan all markdown files in the vault for occurrences of citekeys listed
   * in `renameMap` (old → new) and return a plan describing every file and
   * line that needs to change.
   *
   * Keys are matched by {@link scanCitekeys} (Pandoc's grammar: the maximal key
   * run with trailing punctuation stripped), so `@smith2005` never matches
   * inside `@smith2005a`, an `@` glued to a word (an email) is skipped, and
   * sentence-final `@smith2005.` is matched. The same scan drives the replace,
   * so the plan and the edit can never disagree.
   */
  async findCitekeyUsagesInVault(
    renameMap: Record<string, string>
  ): Promise<Map<TFile, import('../modals/citekeyRenameModal').CitekeyChange[]>> {
    const { vault } = this.plugin.app;
    const plan: Map<TFile, import('../modals/citekeyRenameModal').CitekeyChange[]> = new Map();

    for (const file of vault.getMarkdownFiles()) {
      const content = await vault.read(file);
      const lines = content.split('\n');
      const byKey = new Map<string, number[]>();
      for (let i = 0; i < lines.length; i++) {
        for (const hit of scanCitekeys(lines[i])) {
          const to = renameMap[hit.key];
          if (!to || to === hit.key) continue;
          const arr = byKey.get(hit.key) ?? [];
          arr.push(i + 1); // 1-based
          byKey.set(hit.key, arr);
        }
      }
      if (byKey.size) {
        plan.set(
          file,
          [...byKey].map(([oldKey, lineNumbers]) => ({
            oldKey,
            newKey: renameMap[oldKey],
            lines: lineNumbers,
          }))
        );
      }
    }

    return plan;
  }

  /**
   * Apply a rename plan produced by `findCitekeyUsagesInVault` to the vault.
   * Each file is read, every matching citekey is replaced, and the file is
   * written back atomically with `vault.process` — so Obsidian's own link
   * cascade, or a user edit, landing in the read-modify-write gap cannot be
   * clobbered.
   */
  async applyRenames(
    plan: Map<TFile, import('../modals/citekeyRenameModal').CitekeyChange[]>
  ): Promise<void> {
    const { vault } = this.plugin.app;
    for (const [file, changes] of plan) {
      const renameMap: Record<string, string> = {};
      for (const { oldKey, newKey } of changes) renameMap[oldKey] = newKey;
      await vault.process(file, (content) => replaceCitekeys(content, renameMap));
    }
  }

  /**
   * Resolve a note's `zotero-key` frontmatter value — `KEY` (My Library) or
   * `KEYgGROUPID` (a group library) — to the item's current citekey in the
   * loaded library. The stable item key is what links a note to its Zotero
   * item across citekey renames.
   */
  findCitekeyByStableKey(stable: string): string | null {
    const match = /^(.*?)(?:g(\d+))?$/.exec(stable);
    const key = match?.[1] ?? stable;
    const groupID = match?.[2] ? Number(match[2]) : null;

    // Prefer the persistent item-key index. `mergeZoteroEntry` de-dupes bibCache
    // by CITEKEY, so when the SAME citekey exists in two libraries (a duplicate
    // across My Library and a group) the newer copy SHADOWS the other and the
    // shadowed item key is gone from bibCache — even though the note points at
    // it. The index retains every item key we have ever seen. Require the
    // resolved citekey to still be loaded, so a disabled/removed library does
    // NOT resolve.
    const indexed = this._zoteroKeyToCitekey.get(key);
    if (indexed && this.bibCache.has(indexed)) return indexed;

    for (const [citekey, entry] of this.bibCache) {
      const e = entry as { _zoteroKey?: string; groupID?: number };
      if (e?._zoteroKey !== key) continue;
      if (groupID != null && e.groupID !== groupID) continue;
      return citekey;
    }
    return null;
  }

  /**
   * Reconcile every literature note (a markdown file carrying `zotero-key`)
   * against the loaded library: match by the stable key, and where the note's
   * filename or `citekey:` no longer equals the item's citekey, plan a rename.
   * Also plans the derived files (transcriptions, translations) whose name
   * starts with the stale `@key`. Reads only metadata + the vault file list, so
   * it is cheap; nothing is changed until `applyCitekeyReconcile`.
   */
  async planCitekeyReconcile(): Promise<CitekeyReconcilePlan> {
    const { vault, metadataCache } = this.plugin.app;

    const notes: ReconcileNote[] = [];
    for (const file of vault.getMarkdownFiles()) {
      const fm = metadataCache.getFileCache(file)?.frontmatter;
      const zk = readStableKey(fm);
      if (typeof zk !== 'string' || !zk.trim()) continue;
      const ck = typeof fm?.citekey === 'string' ? fm.citekey : null;
      notes.push({
        path: file.path,
        basename: file.basename,
        citekey: ck,
        zoteroKey: zk.trim(),
      });
    }

    const { renames: planned, unresolved } = planCitekeyReconcile(notes, (stable) =>
      this.findCitekeyByStableKey(stable)
    );

    // Two notes resolving to the SAME citekey means the library really holds two
    // items with one citekey — possible after manual citekey editing (Better
    // BibTeX normally disambiguates with a trailing `a`). No rename can fix it,
    // so report it and leave those notes alone rather than half-applying.
    const byTarget = new Map<string, NoteReconcile[]>();
    for (const r of planned) {
      if (r.newPath === r.path) continue;
      const list = byTarget.get(r.newPath) ?? [];
      list.push(r);
      byTarget.set(r.newPath, list);
    }
    const duplicateCitekeys: Array<{ citekey: string; paths: string[] }> = [];
    const duplicatePaths = new Set<string>();
    for (const [, list] of byTarget) {
      if (list.length > 1) {
        duplicateCitekeys.push({
          citekey: list[0].toKey,
          paths: list.map((r) => r.path),
        });
        for (const r of list) duplicatePaths.add(r.path);
      }
    }

    // A note whose target name is already taken cannot be renamed — UNLESS the
    // occupying file is itself being renamed, which is a cycle (`A → B`, `B → A`:
    // the two notes' names are crossed). A cycle CAN be applied, by exchanging
    // the files through a temporary name, so it is actionable rather than
    // blocked. Anything else whose target is occupied is genuinely blocked.
    const movingFrom = new Set(planned.map((r) => r.path));
    const renames: NoteReconcile[] = [];
    const blocked: NoteReconcile[] = [];
    for (const r of planned) {
      if (duplicatePaths.has(r.path)) continue;
      if (r.newPath === r.path) {
        renames.push(r);
      } else if (!vault.getAbstractFileByPath(r.newPath) || movingFrom.has(r.newPath)) {
        renames.push(r);
      } else {
        blocked.push(r);
      }
    }

    // Cite-only renames: detected from the persisted library cache diff
    // (`pendingCitekeyRenames`), for items with NO literature note. The note
    // pass above cannot see them — there is no note to record the old key.
    // Blocked notes are EXCLUDED too: their file keeps its old name, so
    // rewriting their citations would leave the links pointing at a name that
    // does not exist.
    const noteFromKeys = new Set(
      [...renames, ...blocked]
        .map((r) => r.fromKey)
        .filter((k): k is string => !!k)
    );
    const citeOnly = citeOnlyPairs(this.pendingCitekeyRenames(), noteFromKeys);

    // Derived files follow the old key. This must cover BOTH note-backed
    // renames and cite-only pairs: when the literature note is already current
    // (for example because Midad updated it), there is no NoteReconcile entry,
    // but the transcription/translation files still carry the old key.
    // The `@key` boundary excludes the note itself (`.`), excerpt images (`_`),
    // and suffixed keys (`a`), all of which continue a citekey.
    const derived: DerivedRename[] = [];
    const seen = new Set<string>();
    const conflicts: string[] = [];
    const allFiles = vault.getFiles();
    const derivedPairs: Array<{ fromKey: string; toKey: string }> = [
      ...renames.map((r) => ({ fromKey: r.fromKey, toKey: r.toKey })),
      ...citeOnly,
    ];
    for (const pair of derivedPairs) {
      if (!pair.fromKey || pair.fromKey === pair.toKey) continue;
      for (const file of allFiles) {
        const newName = derivedRenameFor(file.name, pair.fromKey, pair.toKey);
        if (!newName) continue;
        const dir = file.path.replace(/[^/]+$/, '');
        const newPath = normalizePath(`${dir}${newName}`);
        if (seen.has(newPath)) continue;
        if (vault.getAbstractFileByPath(newPath)) {
          conflicts.push(newPath);
          continue;
        }
        seen.add(newPath);
        derived.push({ path: file.path, newPath, fromKey: pair.fromKey, toKey: pair.toKey });
      }
    }

    return { renames, citeOnly, blocked, unresolved, derived, conflicts, duplicateCitekeys };
  }

  /**
   * Apply a reconcile plan. Citations are rewritten FIRST, across the whole
   * vault, so Obsidian never sees a mismatch: by the time a note file is
   * renamed, its links already read the new key and the rename cascade has
   * nothing left to do. Then the notes, their derived files, and the `citekey:`
   * frontmatter follow. Own-template notes are re-rendered by the caller so
   * annotations and excerpt images follow too.
   *
   * `citeOnly` pairs (items with no literature note) go through the same
   * rewrite, and their pending records are cleared once it succeeds.
   */
  async applyCitekeyReconcile(plan: CitekeyReconcilePlan): Promise<{
    notesRenamed: number;
    derivedRenamed: number;
    skipped: string[];
    filesWithCitations: number;
    citeOnlyRewritten: number;
  }> {
    const { vault, fileManager } = this.plugin.app;
    let notesRenamed = 0;
    let derivedRenamed = 0;
    const skipped: string[] = [];

    // A rename whose target is itself being renamed forms a cycle (`@a` ↔ `@b`:
    // the two notes' names are crossed). Cycles are special in TWO ways:
    //   * they cannot be applied in one pass — the two exchange places through
    //     temporary names below; and
    //   * they must NOT feed the citation rewrite. In a cycle the CITekeys are
    //     unchanged (both still exist in the library); only which FILE holds
    //     which item is wrong. Rewriting citations would point them at the wrong
    //     work.
    const movingFrom = new Set(
      plan.renames.filter((r) => r.newPath !== r.path).map((r) => r.path)
    );
    const isCyclic = (r: NoteReconcile) =>
      r.newPath !== r.path && movingFrom.has(r.newPath);

    // ONE rewrite map for note-covered and cite-only renames alike.
    const renameMap: Record<string, string> = {};
    for (const r of plan.renames) {
      if (r.fromKey && r.fromKey !== r.toKey && !isCyclic(r)) {
        renameMap[r.fromKey] = r.toKey;
      }
    }
    for (const c of plan.citeOnly) {
      if (c.fromKey && c.fromKey !== c.toKey) renameMap[c.fromKey] = c.toKey;
    }

    // Rewrite citations BEFORE any rename, so Obsidian's link cascade is a no-op.
    let filesWithCitations = 0;
    if (Object.keys(renameMap).length) {
      const citePlan = await this.findCitekeyUsagesInVault(renameMap);
      await this.applyRenames(citePlan);
      filesWithCitations = citePlan.size;
      await this.clearPendingCitekeyRenames(Object.keys(renameMap));
    }

    // Renames whose target is free are applied directly (see `isCyclic` above).
    const rekey = async (r: NoteReconcile): Promise<void> => {
      if (!r.rekeyFrontmatter) return;
      const target = vault.getAbstractFileByPath(r.newPath);
      if (target instanceof TFile) {
        await fileManager.processFrontMatter(
          target,
          (fm: Record<string, unknown>) => {
            fm.citekey = r.toKey;
          }
        );
      }
    };

    for (const r of plan.renames) {
      if (isCyclic(r)) continue;
      const file = vault.getAbstractFileByPath(r.path);
      if (!(file instanceof TFile)) continue;
      if (r.newPath !== r.path) {
        if (vault.getAbstractFileByPath(r.newPath)) {
          skipped.push(r.newPath);
          continue;
        }
        await vault.rename(file, r.newPath);
        notesRenamed++;
      }
      await rekey(r);
    }

    // A cycle: move every member aside to a temporary name first (which frees
    // all their targets), then move each into place. Without this, a crossed
    // pair is left crossed forever — each rename's target is occupied by the
    // other, so both look "blocked".
    const cyclic = plan.renames.filter(isCyclic);
    if (cyclic.length) {
      const stashed: Array<{ tmp: string; r: NoteReconcile }> = [];
      let n = 0;
      for (const r of cyclic) {
        const file = vault.getAbstractFileByPath(r.path);
        if (!(file instanceof TFile)) continue;
        const tmp = normalizePath(`${r.path}.sw-swap-${n++}`);
        try {
          await vault.rename(file, tmp);
          stashed.push({ tmp, r });
        } catch (e) {
          console.warn('[sw:reconcile] swap: could not move aside', r.path, e);
          skipped.push(r.path);
        }
      }
      for (const { tmp, r } of stashed) {
        const file = vault.getAbstractFileByPath(tmp);
        if (!(file instanceof TFile)) continue;
        // The target should be free now that every cycle member has moved aside.
        // If something else still holds it (e.g. a rename in this plan that was
        // itself blocked), put this file back rather than leave a temp behind.
        if (vault.getAbstractFileByPath(r.newPath)) {
          try {
            await vault.rename(file, r.path);
          } catch {
            /* leave it under the temp name rather than lose it */
          }
          skipped.push(r.newPath);
          continue;
        }
        try {
          await vault.rename(file, r.newPath);
          notesRenamed++;
          await rekey(r);
        } catch (e) {
          console.warn('[sw:reconcile] swap: could not move into place', tmp, e);
          try {
            await vault.rename(file, r.path);
          } catch {
            /* leave it */
          }
          skipped.push(r.newPath);
        }
      }
    }

    for (const d of plan.derived) {
      const file = vault.getAbstractFileByPath(d.path);
      if (!(file instanceof TFile)) continue;
      if (vault.getAbstractFileByPath(d.newPath)) {
        skipped.push(d.newPath);
        continue;
      }
      try {
        await vault.rename(file, d.newPath);
        derivedRenamed++;
      } catch (e) {
        console.warn('[sw:reconcile] derived rename failed', d.path, e);
        skipped.push(d.path);
      }
    }

    return {
      notesRenamed,
      derivedRenamed,
      skipped,
      filesWithCitations,
      citeOnlyRewritten: plan.citeOnly.length,
    };
  }

  // Build (or rebuild) the global CSL engine from the current bibCache.
  // Must be called after all sources have finished loading.
  // Also (re)builds the Fuse indexes so that reinit() and the vault-file watcher
  // don't need a separate buildFuseIndex() call.
  async buildGlobalEngine() {
    const { settings } = this.plugin;

    debugLog('[sw:bib] buildGlobalEngine, bibCache.size=', this.bibCache.size);
    await this.plugin?.traceStartup?.('bib:setFuse:start', { cache: this.bibCache.size });
    this.setFuse(Array.from(this.bibCache.values()));
    await this.plugin?.traceStartup?.('bib:setFuse:done');

    const style =
      settings.cslStylePath ||
      settings.cslStyleURL ||
      DEFAULT_CSL_STYLE;
    const lang = settings.cslLang || 'en-US';

    await this.plugin?.traceStartup?.('bib:style:start');
    await this.getLangAndStyle(lang, {
      id: style,
      explicitPath: settings.cslStylePath,
    });
    await this.plugin?.traceStartup?.('bib:style:done');
    if (!this.styleCache.has(style)) return;

    try {
      await this.plugin?.traceStartup?.('bib:buildEngine:start');
      this.engine = this.buildEngine(
        lang,
        this.langCache,
        style,
        this.styleCache,
        this.bibCache
      );
      await this.plugin?.traceStartup?.('bib:buildEngine:done');
    } catch (e) {
      console.error(e);
    }
  }

  buildEngine(
    lang: string,
    langCache: Map<string, string>,
    style: string,
    styleCache: Map<string, string>,
    bibCache: Map<string, PartialCSLEntry>
  ): CslEngine {
    const styleXML = styleCache.get(style);
    if (!styleXML) {
      throw new Error(
        'attempting to build citproc engine with empty CSL style'
      );
    }
    if (!langCache.get(lang)) {
      throw new Error(
        'attempting to build citproc engine with empty CSL locale'
      );
    }
    const engine = new cslModule.Engine(
      {
        retrieveLocale: (id: string) => {
          return langCache.get(id);
        },
        retrieveItem: (id: string) => {
          return bibCache.get(id);
        },
      },
      styleXML,
      lang
    );
    engine.opt.development_extensions.wrap_url_and_doi = true;
    return engine;
  }

  async getLangAndStyle(
    lang: string,
    style: { id: string; explicitPath?: string }
  ) {
    let styles: string[] = [];
    if (!this.styleCache.has(style.id)) {
      try {
        styles = await this.loadStyles([style]);
      } catch (e) {
        console.error('Error loading style', style, e);
        this.initPromise.resolve();
        return;
      }
    }

    let locales = [lang];
    for (const styleStr of styles) {
      locales = extractRawLocales(styleStr, lang);
    }

    try {
      await this.loadLangs(locales);
    } catch (e) {
      console.error('Error loading lang', lang, e);
      this.initPromise.resolve();
      return;
    }
  }

  async loadLangs(langs: string[]) {
    for (const lang of langs) {
      if (!lang) continue;
      if (!this.langCache.has(lang)) {
        await getCSLLocale(this.langCache, this.plugin.cacheDir, lang);
      }
    }
  }

  async loadStyles(styles: { id?: string; explicitPath?: string }[]) {
    const res: string[] = [];
    for (const style of styles) {
      if (!style.id && !style.explicitPath) continue;
      if (!this.styleCache.has(style.explicitPath ?? style.id)) {
        res.push(
          await getCSLStyle(
            this.styleCache,
            this.plugin.cacheDir,
            style.id,
            style.explicitPath
          )
        );
      }
    }
    return res;
  }

  getNoteForNoteIndex(file: TFile, index: string) {
    if (!this.fileCache.has(file)) {
      return null;
    }

    const cache = this.fileCache.get(file);
    const noteIndex = parseInt(index);

    const cite = cache.citations.find((c) => c.noteIndex === noteIndex);

    if (!cite.note) {
      return null;
    }

    const doc = new DOMParser().parseFromString(cite.note, 'text/html');
    return Array.from(doc.body.childNodes);
  }

  /** Ensure the Zotero select link for a citekey is known — derived from the
   *  entry's `_zoteroKey` (already in the library cache), zero HTTP. Called
   *  from the tooltip/bibliography render paths so links are available even
   *  on a cold start before getZLinksForKeys ran. */
  private ensureZLink(key: string) {
    if (this.zCitekeyToLinks.has(key)) return;
    const item = this.bibCache.get(key);
    const zKey = item?._zoteroKey;
    if (!zKey) return;
    const groupId = item?.groupID ?? 1;
    this.zCitekeyToLinks.set(
      key,
      groupId === 1
        ? `zotero://select/library/items/${zKey}`
        : `zotero://select/groups/${groupId}/items/${zKey}`
    );
  }

  /**
   * Resolve the CSL style to render with. A BARE style name (a Zotero style
   * like `chicago-author-date`, no slash / `.csl` / URL) is resolved against the
   * Zotero styles folder — WITHOUT this, citeproc loads no style and renders
   * title-only. Shared by every rendering path so none can skip it.
   */
  private resolveRenderStyle(style: string | undefined): string {
    const raw = style || DEFAULT_CSL_STYLE;
    const looksBare =
      !/[\\/]/.test(raw) && !/^https?:/i.test(raw) && !/\.csl$/i.test(raw);
    if (!looksBare) return raw;
    return resolveZoteroStylePath(raw, this.plugin.settings.zoteroDataDir) ?? raw;
  }

  /**
   * THE reference-rendering core, independent of any note. Renders `keys` to
   * bibliography entries using a THROWAWAY engine (so live citation numbering
   * and disambiguation are untouched) built over the current `bibCache` with the
   * given style/language.
   *
   * Every consumer (the note-scoped accessor, the export Markdown helper, the
   * import dialogue) goes through this ONE function, so style resolution and the
   * entry_ids walk exist in exactly one place.
   *
   * @returns key → raw entry HTML (still carrying its `csl-entry` wrapper).
   */
  async renderEntries(
    keys: string[],
    opts: { style?: string; lang?: string; suppressUrls?: boolean } = {}
  ): Promise<Map<string, string>> {
    const out = new Map<string, string>();
    const resolved = [...new Set(keys)].filter((k) => this.bibCache.has(k));
    if (!resolved.length) return out;

    await this.plugin.initPromise.promise;
    await this.initPromise.promise;

    const lang = opts.lang ?? this.plugin.settings.cslLang ?? 'en-US';
    const requestedStyle =
      opts.style ?? this.plugin.settings.cslStylePath ?? this.plugin.settings.cslStyleURL;
    let style = this.resolveRenderStyle(requestedStyle);
    if (!this.styleCache.has(style)) {
      // A bare style name resolves to a FILE PATH that was never loaded under
      // that key (`buildEngine` reads XML from `styleCache`), which would throw
      // and silently fall back to the global engine — losing any per-call
      // options. Prefer the key the global engine was actually built with.
      const keyedStyle =
        this.plugin.settings.cslStylePath ||
        this.plugin.settings.cslStyleURL ||
        DEFAULT_CSL_STYLE;
      if (this.styleCache.has(keyedStyle)) style = keyedStyle;
    }

    // citeproc has no "omit URL" switch (only `wrap_url_and_doi`, which makes
    // links clickable). Suppressing them means NOT offering the `URL`/`DOI`
    // variables to this throwaway engine — a style's group/condition then
    // renders nothing for them. Only the copy handed to the engine is stripped;
    // the shared bibCache keeps its fields for every other consumer.
    const bibSource = opts.suppressUrls
      ? new Map(resolved.map((k) => [k, stripUrlFields(this.bibCache.get(k))] as const))
      : this.bibCache;

    let engine: CslEngine;
    try {
      engine = this.buildEngine(
        lang,
        this.langCache,
        style,
        this.styleCache,
        bibSource
      );
    } catch {
      engine = this.engine;
    }
    if (!engine) return out;

    engine.updateItems(resolved);
    for (const key of resolved) engine.retrieveItem(key);

    const bib = engine.makeBibliography();
    // citeproc returns `false` when there is nothing to render.
    if (bib && bib.length) {
      const ids: string[][] = bib[0].entry_ids ?? [];
      bib[1].forEach((entry: string, i: number) => {
        const key = ids[i]?.[0];
        if (!key || typeof entry !== 'string') return;
        // A style that renders nothing emits citeproc's error text; show the
        // citekey instead of the alarming message.
        out.set(key, entry.replace(/\[CSL STYLE ERROR[^\]]*\]/g, `@${key}`));
      });
    }
    return out;
  }

  /**
   * The formatted entries for `keys` as DOM elements, for any UI that shows
   * arbitrary library items rather than a note's own citations (the import
   * dialogue).
   *
   * This returns the SAME citeproc HTML the sidebar and in-body references
   * render — only the `csl-entry` node, without the sidebar's wrapper/button
   * row — so emphasis (an italicised title), small caps, links and every other
   * CSL rule render exactly as they do elsewhere. Context-free: the items need
   * not be cited in any note. Bulk, like `renderReferenceMarkdown`: one
   * throwaway engine renders the whole batch.
   *
   * `suppressUrls` drops the URL/DOI fields for this batch (search-result rows
   * have no use for a click-through link).
   */
  async renderEntryElements(
    keys: string[],
    opts: { style?: string; lang?: string; suppressUrls?: boolean } = {}
  ): Promise<Map<string, HTMLElement>> {
    const entries = await this.renderEntries(keys, opts);
    const out = new Map<string, HTMLElement>();
    for (const [key, html] of entries) {
      const doc = new DOMParser().parseFromString(html, 'text/html');
      const el = (doc.body.querySelector('.csl-entry') ??
        doc.body.firstElementChild) as HTMLElement | null;
      if (!el) continue;
      el.dataset.citekey = key;
      out.set(key, el);
    }
    return out;
  }

  getBibForCiteKey(file: TFile, key: string) {
    if (!this.fileCache.has(file)) {
      return null;
    }

    const cache = this.fileCache.get(file);
    if (!cache.keys.has(key)) {
      return null;
    }

    const html = cache.citeBibMap.get(key);
    if (!html) {
      return null;
    }

    this.ensureZLink(key);

    const doc = new DOMParser().parseFromString(html, 'text/html');
    const el = doc.body.firstElementChild as HTMLElement;
    if (el) {
      el.dataset.citekey = key;
      return this.prepBibHTML(el, file, true);
    }
    return el;
  }

  /**
   * Pre-render full bibliography entries as inline markdown, keyed by citekey.
   * Used by the export pipeline: `[[@key|reference]]` has no pandoc/Zotero
   * equivalent (neither can emit an in-body full reference), so the plugin
   * renders the text itself and the exported document carries it as plain text
   * rather than a Zotero field.
   *
   * A throwaway CSL engine is built so the live citation state (numbering and
   * disambiguation) is not disturbed by rendering extra items.
   */
  async renderReferenceMarkdown(keys: string[]): Promise<Map<string, string>> {
    // Delegates to the shared core; this helper only converts the entries to
    // Markdown, which is what the export needs.
    const entries = await this.renderEntries(keys);
    const out = new Map<string, string>();
    for (const [key, html] of entries) out.set(key, cslEntryHtmlToMarkdown(html));
    return out;
  }

  async getReferenceList(
    file: TFile,
    content: string,
    shouldContinue: () => boolean = () => true
  ) {
    if (!this.plugin) return undefined;
    await this.plugin.initPromise.promise;
    if (!shouldContinue()) return undefined;

    const segs = getCitationSegments(
      content,
      !this.plugin.settings.renderLinkCitations,
      this.plugin.settings.formatLinkAliases
    );

    const processed = segs.map((s) => getCitations(s));

    // Load the persistent cache first so a note with NO citations can return
    // immediately: it needs nothing from the (deferred, CPU-heavy) library load.
    await this.loadRenderedCache();

    if (!processed.length) {
      // Note no longer cites anything — drop any stale persisted entry.
      if (this.renderedCache.has(file.path)) {
        this.renderedCache.delete(file.path);
        this.renderedCacheDirty = true;
        this.scheduleRenderedCacheSave();
      }
      return null;
    }

    const citeKeys = new Set<string>();
    const unresolvedKeys = new Set<string>();
    const resolvedKeys = new Set<string>();
    const globalOnlyKeys = new Set<string>();
    const cachedDoc = this.fileCache.has(file)
      ? this.fileCache.get(file)
      : null;
    const citeBibMap = new Map<string, string>();
    const settings = getScopedSettings(file, this.app);

    processed.forEach((p) =>
      p.citations.forEach((c) => {
        if (c.id && !citeKeys.has(c.id)) {
          citeKeys.add(c.id);
        }
      })
    );

    // "Ensure literature notes exist for all linked citations": when the ACTIVE
    // note's citations are resolved, fill in any missing notes for its linked
    // citations. Bounded to the active note and de-duplicated per session, so
    // this never becomes a vault-wide scan. Skipped during warm-up (which walks
    // many notes and must not create anything).
    if (
      !this.warmingSkipLRU &&
      sweepsNoteOnResolve(this.plugin.settings.missingLinkedNoteAction) &&
      this.app.workspace.getActiveFile()?.path === file.path
    ) {
      void this.ensureLinkedNotesForFile(file, content).catch((e) =>
        console.warn('[sw:notes] linked-note sweep failed', e)
      );
    }

    const areSettingsEqual = equal(settings, cachedDoc?.settings);

    // Persistent render cache: if this note was rendered before and neither
    // its content nor the rendering inputs (style/lang/bib source) changed,
    // reuse the stored citations + bibliography instead of re-running
    // citeproc. No engine build, no cite() — just JSON → FileCache.
    const hash = this.noteCacheHash(file, content, settings);
    const persisted = this.renderedCache.get(file.path);
    const hashMatches = persisted && persisted.contentHash === hash;
    // While the library is still loading (deferred until after startup), trust
    // the persisted render: it was produced from this same content and settings,
    // and the background load re-renders when it arrives. This lets a cited note
    // paint immediately instead of waiting for the library.
    const versionsMatch =
      !persisted ||
      !this.initPromise.settled ||
      this.entryVersionsMatch(persisted, this.bibCache);

    if (
      (!this.backendLoading || !this.initPromise.settled) &&
      (!cachedDoc || !cachedDoc.source) &&
      hashMatches &&
      versionsMatch
    ) {
      // Whole-note replay: content AND every cited Zotero entry unchanged.
      const result = this.fileCacheFromPersisted(file, persisted);
      if (!this.warmingSkipLRU) this.fileCache.set(file, result);
      this.dispatchResult(file, result, hash);
      return result.bib;
    }

    // We need an engine now: fetch just this note's keys while the library is
    // loading, otherwise wait for it (already resolved, or about to be).
    if (this.backendLoading) {
      const needed = new Set<string>();
      processed.forEach((p) =>
        p.citations.forEach((c) => {
          if (c.id) needed.add(c.id);
        })
      );
      await this.ensureKeysForRender([...needed]);
      if (!shouldContinue()) return undefined;
    } else if (!this.initPromise.settled) {
      // The library is lazy now (never loaded at startup). Ask for it in the
      // background and leave this note for the re-render that follows; a note
      // with a persisted render already replayed above.
      this.plugin?.requestLibraryLoad?.();
      return null;
    }

    const source =
      cachedDoc?.source && areSettingsEqual
        ? cachedDoc.source
        : await this.loadScopedEngine(settings);
    if (!shouldContinue()) return undefined;

    this.updateScopedWatchedBibPaths(file, settings);

    const setNull = (): null => {
      const result: FileCache = {
        keys: citeKeys,
        resolvedKeys,
        unresolvedKeys,
        globalOnlyKeys,
        bib: null,
        citations: [],
        citeBibMap,
        settings: null,
        source,
      };

      if (!this.warmingSkipLRU) this.fileCache.set(file, result);
      this.dispatchResult(file, result);

      return null;
    };

    if (!source?.engine) {
      return setNull();
    }

    // Load snapshot citekeys (fast regex, no full parse) if the file has a
    // sw-snapshot frontmatter key. These are used only for colour comparison —
    // the global engine always handles rendering.
    const snapshotKeys: Set<string> = settings?.snapshotBib?.length
      ? await this.loadSnapshotKeys(settings.snapshotBib)
      : new Set();
    const hasSnapshot = snapshotKeys.size > 0;

    citeKeys.forEach((k) => {
      if (source.bibCache.has(k)) {
        resolvedKeys.add(k);
        if (hasSnapshot && !snapshotKeys.has(k)) {
          globalOnlyKeys.add(k); // in global library but not saved to snapshot → yellow
        }
      } else {
        unresolvedKeys.add(k);
      }
    });

    const filtered = processed.filter((s) =>
      s.citations.every((c) => {
        if (source.bibCache.has(c.id)) {
          resolvedKeys.add(c.id);
          if (hasSnapshot && !snapshotKeys.has(c.id)) {
            globalOnlyKeys.add(c.id);
          }
          return true;
        } else {
          unresolvedKeys.add(c.id);
          return false;
        }
      })
    );

    // Do we need this?
    // source.engine.updateItems(Array.from(resolvedKeys));

    // Partial re-render: content + settings unchanged (hash matched), but some
    // Zotero entries changed since the cached render. If every changed entry
    // kept its author+year, all inline citations are provably identical
    // (disambiguation only depends on author/year) — reuse the cached
    // citations and rebuild ONLY the bibliography. This skips the expensive
    // `cite()` cluster processing for notes that cite a just-edited entry.
    let citations: RenderedCitation[];
    const { changed, allAuthorYearStable } = hashMatches && persisted
      ? this.changedKeyStatus(persisted, source.bibCache)
      : { changed: [], allAuthorYearStable: false };
    if (
      hashMatches &&
      persisted &&
      changed.length > 0 &&
      allAuthorYearStable
    ) {
      // Ensure the engine has all items so makeBibliography covers the full
      // reference list (cite() would normally register them during cluster
      // processing). updateItems alone keeps stale cached item data for
      // already-registered keys — force a re-fetch so the bibliography shows
      // the changed entries.
      source.engine.updateItems(Array.from(resolvedKeys));
      for (const key of changed) {
        source.engine.retrieveItem(key);
      }
      citations = persisted.citations;
      if (!shouldContinue()) return undefined;
    } else {
      citations = cite(source.engine, filtered);
      if (!shouldContinue()) return undefined;
    }

    if (
      cachedDoc &&
      equal(cachedDoc.citations, citations) &&
      areSettingsEqual
    ) {
      return cachedDoc.bib;
    }

    const bib = source.engine.makeBibliography();

    // citeproc returns `false` when there is nothing to render.
    if (!bib || !bib.length) {
      return setNull();
    }

    const metadata = bib[0];
    const entries = bib[1];
    const htmlStr = [metadata.bibstart];

    metadata.entry_ids?.forEach((e: string[], i: number) => {
      let entry = entries[i];
      // citeproc can list an entry id with no rendered entry for it (seen with
      // a completely contentless item), which left `entries[i]` undefined and
      // threw on `.replace`, aborting the WHOLE bibliography.
      if (typeof entry !== 'string') return;
      entry = entry.replace(/>/, ` data-citekey="${e[0]}">`);
      // A CSL style that produces nothing for an item (e.g. a contentless
      // `interview`) makes citeproc emit "[CSL STYLE ERROR: reference with no
      // printed form.]". Show the citekey instead of the alarming message.
      if (entry.includes('CSL STYLE ERROR')) {
        entry = entry.replace(/\[CSL STYLE ERROR[^\]]*\]/g, `@${e[0]}`);
      }
      entries[i] = entry;
      citeBibMap.set(e[0], entry);
    });

    for (const entry of entries) {
      if (typeof entry === 'string') htmlStr.push(entry);
    }

    htmlStr.push(metadata.bibend);
    let parsed = entries.length
      ? (new DOMParser().parseFromString(htmlStr.join(''), 'text/html').body
          .firstElementChild as HTMLElement)
      : null;

    if (parsed) {
      if (
        this.plugin.settings.pullFromZotero &&
        !settings?.bibliography?.length
      ) {
        await this.getZLinksForKeys(resolvedKeys);
        if (!shouldContinue()) return undefined;
      }
      parsed = this.prepBibHTML(parsed, file);
    }

    const result: FileCache = {
      keys: citeKeys,
      resolvedKeys,
      unresolvedKeys,
      globalOnlyKeys,
      bib: parsed,
      citations,
      citeBibMap,
      settings,
      source,
    };

    if (!this.warmingSkipLRU) this.fileCache.set(file, result);
    if (this.backendLoading) {
      // Partial (on-demand) render: don't persist it and don't record the
      // content hash, so the re-render after the full load isn't skipped.
      this.dispatchResult(file, result);
    } else {
      this.persistFileCache(file, result, hash);
      this.dispatchResult(file, result, hash);
    }

    return result.bib;
  }

  /** Load citekeys from a snapshot .bib file using a fast regex scan —
   *  no full CSL parse needed since we only need the entry IDs. */
  private async loadSnapshotKeys(paths: string[]): Promise<Set<string>> {
    const keys = new Set<string>();
    for (const p of paths) {
      try {
        let text: string;
        if (isAbsolutePath(p)) {
          const buf = await FileSystemAdapter.readLocalFile(p);
          text = new TextDecoder().decode(buf);
        } else {
          text = await this.app.vault.adapter.read(normalizePath(p));
        }
        for (const m of text.matchAll(/@\w+\s*\{\s*([^,\s\n]+)\s*,/gm)) {
          keys.add(m[1].trim());
        }
      } catch {
        // File missing or unreadable — treat snapshot as empty.
      }
    }
    return keys;
  }

  /** Return all CSL entries for the citekeys currently used in `file`,
   *  drawing from the global library (so Zotero-only entries are included).
   *  Returns null if the file has no resolved or global-only keys yet. */
  snapshotEntries(file: TFile): PartialCSLEntry[] | null {
    const cache = this.fileCache.get(file);
    if (!cache) return null;
    const allKeys = new Set([...cache.resolvedKeys, ...cache.globalOnlyKeys]);
    if (!allKeys.size) return null;
    const entries: PartialCSLEntry[] = [];
    for (const key of allKeys) {
      const entry = this.bibCache.get(key);
      if (entry) entries.push(entry);
    }
    return entries.length ? entries : null;
  }

  /**
   * Populate the Zotero select-links + PDF-attachment maps for citekeys.
   * The `zotero://select` URL is built from the `_zoteroKey` already stored
   * in every CSL entry (item key from the library fetch) — ZERO HTTP calls.
   * PDF attachments still require a per-item fetch; only uncached keys are
   * fetched, and the maps are persisted (`.scholar-weft/zlinks.json`) so cold
   * starts skip the network entirely.
   */
  async getZLinksForKeys(citekeys: Set<string>) {
    // 1) Instant: derive select URLs from _zoteroKey, no network.
    citekeys.forEach((key) => {
      if (this.zCitekeyToLinks.has(key)) return;
      const item = this.bibCache.get(key);
      const zKey = item?._zoteroKey;
      if (!zKey) return;
      const groupId = item?.groupID ?? 1;
      const link =
        groupId === 1
          ? `zotero://select/library/items/${zKey}`
          : `zotero://select/groups/${groupId}/items/${zKey}`;
      this.zCitekeyToLinks.set(key, link);
    });

    // 2) Fetch PDF attachments only when the "show PDF links" setting is on,
    //    for keys that have a link but no cached attachment list yet.
    //    Batched per group, sequential per key (Zotero local API). Persisted
    //    so this only runs once per key ever. Skipped entirely during
    //    background warm-up.
    const queries: Record<number, string[]> = {};
    citekeys.forEach((key) => {
      if (this.zCitekeyToPDFLinks.has(key)) return;
      const item = this.bibCache.get(key);
      if (!item) return;
      const id = item.groupID;
      if (id === undefined) return;
      if (!queries[id]) queries[id] = [];
      queries[id].push(key);
    });
    if (
      this.warmingSkipPDFs ||
      this.plugin.settings.showPdfLinks === false ||
      !Object.keys(queries).length
    ) {
      return;
    }

    for (const id of Object.keys(queries)) {
      const groupId = Number(id);
      try {
        const items = await this.getZoteroAdapter().getItemsForCiteKeys(
          queries[groupId],
          groupId
        );
        if (items?.length) {
          for (const item of items) {
            const bbt = item as BbtItem;
            const key = bbt.citekey || bbt.citationKey;
            if (bbt.attachments?.length) {
              const attLinks: string[] = [];
              for (const att of bbt.attachments) {
                if (/\.pdf$/.test(att.path)) {
                  attLinks.push(att.path);
                }
              }
              if (attLinks.length) {
                this.zCitekeyToPDFLinks.set(key, attLinks);
              }
            }
          }
        }
      } catch {
        //
      }
    }
    void this.plugin.persistZLinks?.();
  }

  /** Persist the Zotero link maps (debounced by caller). */
  async saveZLinks() {    try {
      const dir = normalizePath(SW_CACHE_DIR);
      if (!(await this.app.vault.adapter.exists(dir))) {
        await this.app.vault.adapter.mkdir(dir);
      }
      await this.app.vault.adapter.write(
        normalizePath(`${SW_CACHE_DIR}/zlinks.json`),
        JSON.stringify({
          links: Object.fromEntries(this.zCitekeyToLinks),
          pdfs: Object.fromEntries(this.zCitekeyToPDFLinks),
        })
      );
    } catch (e) {
      console.warn('[lc] saveZLinks: error', e);
    }
  }

  /** Restore the persisted Zotero link maps (call once at startup). */
  async loadZLinks() {
    try {
      const raw = await this.app.vault.adapter.read(
        normalizePath(`${SW_CACHE_DIR}/zlinks.json`)
      );
      const data = JSON.parse(raw) as CacheFile;
      if (data?.links) {
        for (const [k, v] of Object.entries(data.links)) {
          this.zCitekeyToLinks.set(k, v);
        }
      }
      if (data?.pdfs) {
        for (const [k, v] of Object.entries(data.pdfs)) {
          this.zCitekeyToPDFLinks.set(k, v);
        }
      }
    } catch {
      // no persisted links yet — first run populates them
    }
  }

  /**
   * Record a selection: the citekey as most recent, and — when the selection
   * came from a query — the query that produced it, so the 0-character popup
   * can lead with those results again. Persisted fire-and-forget (selections
   * are user-paced).
   */
  rememberSelection(
    citekey: string,
    search: { query: string; doubleAt: boolean; notePath: string }
  ): void {
    if (search.notePath) {
      const now = Date.now();
      if (citekey) {
        this.recentKeys = recordRecentKey(this.recentKeys, search.notePath, citekey);
        this.globalRecentKeys = touchRecentKey(this.globalRecentKeys, citekey);
      }
      this.queryHistory = recordQuery(
        this.queryHistory,
        search.notePath,
        search,
        now
      );
      if (search.query) {
        this.globalQueryHistory = touchQueryHistory(
          this.globalQueryHistory,
          search,
          now
        );
      }
    }
    void this.saveRecentKeys();
  }

  /** Persist the per-note MRU lists + last queries (`.scholar-weft/recent-keys.json`). */
  async saveRecentKeys(): Promise<void> {
    try {
      const dir = normalizePath(SW_CACHE_DIR);
      if (!(await this.app.vault.adapter.exists(dir))) {
        await this.app.vault.adapter.mkdir(dir);
      }
      await this.app.vault.adapter.write(
        normalizePath(`${SW_CACHE_DIR}/recent-keys.json`),
        JSON.stringify({
          recentKeys: this.recentKeys,
          globalRecentKeys: this.globalRecentKeys,
          queryHistory: this.queryHistory,
          globalQueryHistory: this.globalQueryHistory,
        })
      );
    } catch (e) {
      console.warn('[sw] saveRecentKeys: error', e);
    }
  }

  /** Restore the per-note MRU lists + last queries (call once at startup). */
  async loadRecentKeys(): Promise<void> {
    try {
      const raw = await this.app.vault.adapter.read(
        normalizePath(`${SW_CACHE_DIR}/recent-keys.json`)
      );
      const data = JSON.parse(raw) as CacheFile;
      const map = data?.recentKeys;
      if (map && typeof map === 'object' && !Array.isArray(map)) {
        const out: RecentKeysMap = {};
        for (const [path, list] of Object.entries(map as Record<string, unknown>)) {
          if (Array.isArray(list)) {
            const keys = list.filter(
              (k: unknown): k is string => typeof k === 'string' && !!k
            );
            if (keys.length) out[path] = keys;
          }
        }
        this.recentKeys = out;
      }
      // Global MRU: an explicit list, migrated from the very first format
      // (a bare `keys` array) when present.
      const globalList = Array.isArray(data?.globalRecentKeys)
        ? data.globalRecentKeys
        : Array.isArray(data?.keys)
          ? data.keys
          : null;
      if (globalList) {
        this.globalRecentKeys = globalList.filter(
          (k: unknown): k is string => typeof k === 'string' && !!k
        );
      }
      const toEntry = (e: unknown): QueryEntry | null => {
        if (!e || typeof e !== 'object') return null;
        const o = e as { query?: unknown; doubleAt?: unknown; at?: unknown };
        return typeof o.query === 'string' && o.query
          ? {
              query: o.query,
              doubleAt: !!o.doubleAt,
              at: typeof o.at === 'number' ? o.at : 0,
            }
          : null;
      };

      const history = data?.queryHistory;
      if (history && typeof history === 'object' && !Array.isArray(history)) {
        const out: QueryHistoryMap = {};
        for (const [path, list] of Object.entries(history)) {
          if (!Array.isArray(list)) continue;
          const entries = list
            .map(toEntry)
            .filter((e): e is QueryEntry => e !== null);
          if (entries.length) out[path] = entries;
        }
        this.queryHistory = out;
      } else if (data?.lastSearches && typeof data.lastSearches === 'object') {
        // Migrate the earlier single-per-note `lastSearches` shape.
        const out: QueryHistoryMap = {};
        for (const [path, entryRaw] of Object.entries(
          data.lastSearches
        )) {
          const entry = toEntry(entryRaw);
          if (entry) out[path] = [entry];
        }
        this.queryHistory = out;
      }

      if (Array.isArray(data?.globalQueryHistory)) {
        this.globalQueryHistory = data.globalQueryHistory
          .map(toEntry)
          .filter((e: QueryEntry | null): e is QueryEntry => e !== null);
      }
    } catch {
      // no persisted list yet — first run
    }
  }

  /** The content-hash of the CURRENTLY APPLICABLE template source. */
  private hashString(s: string): string {
    let h = 0x811c9dc5;
    for (let i = 0; i < s.length; i++) {
      h ^= s.charCodeAt(i);
      h = Math.imul(h, 0x01000193);
    }
    return (h >>> 0).toString(16);
  }

  /** Do we have a library-wide child-presence index? */
  presenceReady = false;

  /** Collection key → display node, for the import dialogue's collection filter. */
  collectionNodes: CollectionNode[] = [];
  /** Have the collections been fetched (native API) at least once? */
  collectionsReady = false;

  /**
   * Build the collection-name index (key → "Parent > Child" path) the import
   * dialogue filters by. Native API only; a null read (Zotero down) leaves the
   * previous index in place rather than wiping it.
   */
  async buildCollectionsIndex(): Promise<void> {
    const { settings } = this.plugin;
    if (settings.useNativeZoteroAPI === false) return;
    const port = settings.zoteroPort ?? DEFAULT_ZOTERO_PORT;
    const nodes: CollectionNode[] = [];
    for (const group of settings.zoteroGroups ?? []) {
      const raw = await fetchCollectionsNative(port, group.id);
      if (!raw) continue;
      nodes.push(...buildCollectionNodes(raw, group.id));
    }
    this.collectionNodes = nodes;
    this.collectionsReady = true;
  }

  /** Fetch the collection index once (the first time something needs it). */
  async ensureCollectionsIndex(): Promise<void> {
    if (this.collectionsReady) return;
    await this.buildCollectionsIndex();
  }

  /** Drop the collection index so the next `ensure…` rebuilds it. */
  invalidateCollectionsIndex(): void {
    this.collectionsReady = false;
  }

  /**
   * The collections an entry belongs to, resolved to name/path from the cached
   * index. Empty when the item is in none (or the index is not built yet). Used
   * to populate the note template's `zotero-collections` property.
   */
  collectionsForEntry(
    entry: PartialCSLEntry | null | undefined
  ): NoteContextCollection[] {
    const keys = (entry as { _collections?: unknown } | null | undefined)
      ?._collections;
    if (!Array.isArray(keys) || !keys.length) return [];
    const raw = entry as { groupID?: number } | null | undefined;
    const groupID = raw?.groupID && raw.groupID !== 1 ? raw.groupID : 1;
    const byKey = new Map(
      this.collectionNodes
        .filter((n) => n.groupID === groupID)
        .map((n) => [n.key, n] as const)
    );
    const out: NoteContextCollection[] = [];
    for (const k of keys) {
      const node = typeof k === 'string' ? byKey.get(k) : undefined;
      if (node) {
        out.push({
          key: node.key,
          name: node.name,
          path: node.path ? node.path.split(' > ') : [],
        });
      }
    }
    return out;
  }

  /**
   * Build the child-presence index (one pass per child type) so the import
   * dialogue's has-notes / PDF / annotations filters are accurate library-wide.
   * Native API only.
   */
  async buildChildPresenceIndex(): Promise<void> {
    const { settings } = this.plugin;
    if (settings.useNativeZoteroAPI === false) return;
    const port = settings.zoteroPort ?? DEFAULT_ZOTERO_PORT;
    const presence: Record<
      string,
      import('src/template/child-presence').ChildPresence
    > = { ...(this.syncState.presence ?? {}) };
    for (const group of settings.zoteroGroups ?? []) {
      const rows = await fetchLibraryChildRowsNative(port, group.id);
      if (!rows) continue;
      const attToItem = new Map<string, string>();
      for (const a of rows.attachments) attToItem.set(a.itemKey, a.parentItem);
      const built = buildChildPresence({
        attachments: rows.attachments,
        annotations: rows.annotations,
        notes: rows.notes,
        attachmentToItem: attToItem,
      });
      // Key by the SAME stable key the dialogue looks up (`KEY` for the personal
      // library, `KEYgGROUPID` for a group), so a group item is not shadowed by
      // a personal item that happens to share its key.
      const gid = group.id === 1 ? null : group.id;
      for (const [k, v] of Object.entries(built)) {
        presence[indexedKeyFor(k, gid)] = v;
      }
    }
    this.syncState = { ...this.syncState, presence };
    this.presenceReady = true;
    await this.saveSyncState();
  }

  /** True once the fetched-children cache has been read from disk. */
  childrenCacheLoaded = false;

  /**
   * Load the fetched-children cache (idempotent).
   *
   * Deliberately NOT part of `onload`: it is only needed when a literature note
   * is imported/updated, so it loads lazily (and via the deferred startup
   * queue) instead of competing with Obsidian's startup.
   */
  async loadChildrenCache(): Promise<void> {
    if (this.childrenCacheLoaded) return;
    this.childrenCacheLoaded = true;
    try {
      const raw = await this.app.vault.adapter.read(
        normalizePath(`${SW_CACHE_DIR}/children-cache.json`)
      );
      const data = JSON.parse(raw) as ChildrenCacheData;
      if (data && typeof data === 'object') this.childrenCache = data;
    } catch {
      /* first run */
    }
  }

  /** Load the children cache on first use. */
  async ensureChildrenCacheLoaded(): Promise<void> {
    await this.loadChildrenCache();
  }

  /** Persist the fetched-children cache (debounced by the caller). */
  async saveChildrenCache(): Promise<void> {
    // Never write a partial cache: `childrenCache` is empty until the disk copy
    // has been read, so saving before the lazy load would drop every entry.
    if (!this.childrenCacheLoaded) return;
    try {
      const dir = normalizePath(SW_CACHE_DIR);
      if (!(await this.app.vault.adapter.exists(dir))) {
        await this.app.vault.adapter.mkdir(dir);
      }
      await this.app.vault.adapter.write(
        normalizePath(`${SW_CACHE_DIR}/children-cache.json`),
        JSON.stringify(this.childrenCache)
      );
    } catch (e) {
      console.warn('[sw] saveChildrenCache failed:', e);
    }
  }

  private _childrenCacheTimer: number | null = null;

  /** Debounced persist of the fetched-children cache. */
  scheduleChildrenCacheSave(): void {
    if (this._childrenCacheTimer != null) return;
    this._childrenCacheTimer = window.setTimeout(() => {
      this._childrenCacheTimer = null;
      void this.saveChildrenCache();
    }, 2500);
  }

  /**
   * Drop one item's cached children snapshot so the NEXT render re-fetches it.
   *
   * The cache is keyed by the parent item's `_version`, but annotation edits do
   * NOT bump that version — so a version match can otherwise serve a stale tag
   * set or annotation text. The sync delta already force-fetches the render it
   * triggers (`skipChildCache`); evicting here also protects a manual update or
   * re-import that lands before the next poll. Cheap: the next read refetches.
   */
  evictChildrenCache(stableKey: string): void {
    if (!stableKey || !(stableKey in this.childrenCache)) return;
    const next = { ...this.childrenCache };
    delete next[stableKey];
    this.childrenCache = next;
    this.scheduleChildrenCacheSave();
  }

  /** Load the template timeline (once at startup). */
  async loadTemplateHistory(): Promise<void> {
    try {
      const raw = await this.app.vault.adapter.read(
        normalizePath(`${SW_CACHE_DIR}/template-history.json`)
      );
      const data = JSON.parse(raw) as CacheFile;
      if (Array.isArray(data?.entries)) {
        this.templateTimeline = {
          entries: data.entries.filter(
            (e: unknown): e is { hash: string; at: number } =>
              !!e &&
              typeof (e as { hash?: unknown }).hash === 'string' &&
              typeof (e as { at?: unknown }).at === 'number'
          ),
        };
      }
    } catch {
      /* first run */
    }
  }

  private async saveTemplateHistory(): Promise<void> {
    try {
      const dir = normalizePath(SW_CACHE_DIR);
      if (!(await this.app.vault.adapter.exists(dir))) {
        await this.app.vault.adapter.mkdir(dir);
      }
      await this.app.vault.adapter.write(
        normalizePath(`${SW_CACHE_DIR}/template-history.json`),
        JSON.stringify(this.templateTimeline)
      );
    } catch (e) {
      console.warn('[sw] saveTemplateHistory failed:', e);
    }
  }

  /**
   * Record the currently-applicable template's hash in the timeline. Called on
   * startup, when the template setting changes, and when the template FILE
   * changes. An unchanged hash appends nothing, so a spurious mtime bump cannot
   * split a range.
   *
   * Recording continues EVEN WHEN template updates are declined — the timeline
   * is a record of reality, so re-enabling later catches up correctly.
   */
  async recordCurrentTemplate(templateSource: string): Promise<boolean> {
    const hash = templateSource ? this.hashString(templateSource) : '';
    const { timeline, changed } = recordTemplateHash(
      this.templateTimeline,
      hash,
      Date.now()
    );
    if (changed) {
      this.templateTimeline = timeline;
      await this.saveTemplateHistory();
      debugLog('[sw:template] template changed → hash', hash);
    }
    return changed;
  }

  /** Hash of the applicable template right now. */
  get currentTemplateHash(): string {
    return currentHash(this.templateTimeline);
  }

  /** Restore the Zotero child-delta watermark + attachment map (once at startup). */
  async loadSyncState(): Promise<void> {
    try {
      const raw = await this.app.vault.adapter.read(
        normalizePath(`${SW_CACHE_DIR}/sync-state.json`)
      );
      const data = JSON.parse(raw) as CacheFile;
      this.syncState = {
        versions:
          data?.versions && typeof data.versions === 'object' ? data.versions : {},
        attachments:
          data?.attachments && typeof data.attachments === 'object'
            ? data.attachments
            : {},
        libraryFolders:
          data?.libraryFolders && typeof data.libraryFolders === 'object'
            ? data.libraryFolders
            : {},
      };
      seedFolderNames(this.syncState.libraryFolders);
    } catch {
      // first run — no watermark yet
    }
  }

  async saveSyncState(): Promise<void> {
    try {
      const dir = normalizePath(SW_CACHE_DIR);
      if (!(await this.app.vault.adapter.exists(dir))) {
        await this.app.vault.adapter.mkdir(dir);
      }
      this.syncState = {
        ...this.syncState,
        libraryFolders: folderNameSnapshot(),
      };
      await this.app.vault.adapter.write(
        normalizePath(`${SW_CACHE_DIR}/sync-state.json`),
        JSON.stringify(this.syncState)
      );
    } catch (e) {
      console.warn('[sw] saveSyncState failed:', e);
    }
  }

  /**
   * old→new citekey pairs awaiting a vault rewrite. Chains are resolved
   * transitively (a→b then b→c yields a→c), since only the final key exists.
   */
  pendingCitekeyRenames(): Map<string, string> {
    const raw = this.syncState?.pendingCitekeyRenames ?? {};
    const out = new Map<string, string>();
    for (const from of Object.keys(raw)) {
      let to = raw[from];
      const seen = new Set([from]);
      while (to && raw[to] !== undefined && !seen.has(to)) {
        seen.add(to);
        to = raw[to];
      }
      if (to && to !== from) out.set(from, to);
    }
    return out;
  }

  /** Merge detected renames into the pending set and persist immediately. */
  private async recordPendingCitekeyRenames(
    renamed: Map<string, string>
  ): Promise<void> {
    const pending = { ...(this.syncState.pendingCitekeyRenames ?? {}) };
    let changed = false;
    for (const [from, to] of renamed) {
      if (!from || !to || from === to || pending[from] === to) continue;
      pending[from] = to;
      changed = true;
    }
    if (!changed) return;
    this.syncState = { ...this.syncState, pendingCitekeyRenames: pending };
    await this.saveSyncState();
  }

  /** Drop pairs once their citations have been rewritten. */
  private async clearPendingCitekeyRenames(
    applied: Iterable<string>
  ): Promise<void> {
    const pending = { ...(this.syncState.pendingCitekeyRenames ?? {}) };
    let changed = false;
    for (const from of applied) {
      if (from in pending) {
        delete pending[from];
        changed = true;
      }
    }
    if (!changed) return;
    this.syncState = { ...this.syncState, pendingCitekeyRenames: pending };
    await this.saveSyncState();
  }

  /**
   * Is a child delta a SUBSTANTIVE change to what a note imports?
   *
   * Zotero bumps an item's version for changes a note does not care about —
   * most commonly an attachment's `lastRead`, set the moment a PDF is opened.
   * That bumps the version without touching `dateModified`, so a delta whose
   * `dateModified` matches the snapshot we already rendered changed nothing the
   * note imports. When there is no snapshot to compare against (the note was
   * never rendered), err on the side of updating.
   */
  private childDeltaSubstantive(
    kind: 'attachment' | 'annotation',
    key: string,
    parentItem: string,
    dateModified: string | undefined,
    lastRead: number | null | undefined,
    groupID: number
  ): boolean {
    if (!dateModified) return true;
    // Owning top-level item: an attachment points at it; an annotation points
    // at its attachment, resolved through the map.
    const itemKey =
      kind === 'attachment' ? parentItem : this.syncState.attachments[parentItem];
    if (!itemKey) return true;
    const cached = readChildren<{ attachments?: unknown[]; annotations?: unknown[] }>(
      this.childrenCache,
      stableKeyFor(itemKey, groupID)
    );
    if (!cached) {
      // A non-null `lastRead` is what Zotero writes when a PDF is opened. It can
      // arrive before the note's children snapshot exists (a fresh import, or an
      // evicted cache), and there is then no `dateModified` to compare against.
      // Treat it as non-substantive rather than rewriting the note just because
      // the attachment was viewed.
      return !(kind === 'attachment' && typeof lastRead === 'number');
    }
    const list = (kind === 'attachment' ? cached.attachments : cached.annotations) ?? [];
    const prev = (list as ZoteroItem[]).find(
      (c) => String(c?.key ?? c?.data?.key ?? '') === key
    );
    // The attachment is absent from the cached snapshot (first render after it
    // was added): `lastRead` still means this delta is only a PDF-open bump.
    if (!prev && kind === 'attachment' && typeof lastRead === 'number') return false;
    const prevModified = prev?.data?.dateModified;
    if (typeof prevModified !== 'string' || !prevModified) return true;
    return prevModified !== dateModified;
  }

  /**
   * Citekeys whose NOTE content changed in Zotero since the last watermark —
   * from annotation/attachment child deltas. (Metadata changes come from the
   * refresh's `modified` map and are added by the caller.)
   *
   * The FIRST observation only establishes the watermark: everything would look
   * "changed" at `since=0`, so nothing is reported.
   */
  private async collectAutoUpdateCitekeys(): Promise<Set<string>> {
    // Same guard: a partial library would mis-resolve group items.
    if (this.isBackendLoading) return new Set<string>();
    const { settings } = this.plugin;
    const port = settings.zoteroPort ?? DEFAULT_ZOTERO_PORT;
    const citekeys = new Set<string>();

    for (const group of settings.zoteroGroups ?? []) {
      const gid = String(group.id);
      const since = this.syncState.versions[gid] ?? 0;
      if (!since) {
        const v = await fetchLibraryVersionNative(port, group.id);
        if (v) this.syncState.versions[gid] = v;
        continue;
      }
      const delta = await fetchChildDeltaNative(port, group.id, since);
      if (!delta) continue;
      // Ignore version-only bumps (e.g. an attachment's `lastRead` set by
      // opening a PDF): they change nothing the note imports. The delta still
      // refreshes the attachment→item map, it just does not mark the item.
      const attachments = delta.attachments.map((a) => ({
        ...a,
        substantive: this.childDeltaSubstantive(
          'attachment',
          a.key,
          a.parentItem,
          a.dateModified,
          a.lastRead,
          group.id
        ),
      }));
      const annotations = delta.annotations.map((an) => ({
        ...an,
        substantive: this.childDeltaSubstantive(
          'annotation',
          an.key,
          an.parentItem,
          an.dateModified,
          an.lastRead,
          group.id
        ),
      }));
      const { state, changedItemKeys } = await collectChangedItemKeys(
        this.syncState,
        attachments,
        annotations,
        (attachmentKey) => fetchItemParentNative(port, group.id, attachmentKey)
      );
      this.syncState = {
        ...state,
        versions: { ...state.versions, [gid]: delta.version || since },
      };
      for (const itemKey of changedItemKeys) {
        // Annotation/attachment edits don't bump the parent `_version`, so evict
        // the snapshot: the delta-triggered render force-fetches anyway, but a
        // manual update before the next poll must not render stale children.
        const stable = stableKeyFor(itemKey, group.id);
        this.evictChildrenCache(stable);
        const ck = this.findCitekeyByStableKey(stable);
        if (ck) citekeys.add(ck);
      }
    }

    await this.saveSyncState();
    return citekeys;
  }

  /**
   * Reconcile the search recents with the CURRENT library, at REFRESH time so
   * search never has to vet:
   *  - a renamed citekey (old → new, matched by stable `_zoteroKey`) is
   *    REMAPPED, keeping its recency position;
   *  - a citekey that no longer resolves is dropped.
   * Query history holds query STRINGS, not keys, so it needs no reconciliation.
   */
  reconcileRecentKeys(renames: Map<string, string> = new Map()): void {
    const reconcileList = (list: readonly string[]): string[] =>
      reconcileKeys(list, this.bibCache, renames);
    this.globalRecentKeys = reconcileList(this.globalRecentKeys);
    for (const path of Object.keys(this.recentKeys)) {
      const filtered = reconcileList(this.recentKeys[path]);
      if (filtered.length) this.recentKeys[path] = filtered;
      else delete this.recentKeys[path];
    }
    void this.saveRecentKeys();
  }

  private warming = false;
  /** While true (background warm-up), skip the per-citekey PDF-attachment
   *  fetch — it only powers sidebar icons + the mobile link fallback, and
   *  those fetch on demand when the note is actually opened. */
  private warmingSkipPDFs = false;
  /** While true (background warm-up), don't write warmed notes into the
   *  10-slot in-memory LRU — that would churn the active note's entry. The
   *  persistent cache is still updated; opened notes hydrate from it. */
  private warmingSkipLRU = false;

  /**
   * Background warm-up: pre-render citations for files that are NOT currently
   * open (and not already cached), so opening them later is instant — no
   * 1–2 minute first-render wait. Runs at low priority with small yields so
   * the UI stays responsive; it is safe to run WHILE the user is working
   * (each render is fast now that the per-citekey HTTP fetch is gone).
   * Only notes with citations (from the cited-keys index) are considered.
   * Skips the PDF-attachment lookup while warming (near-dead weight — PDFs
   * only power sidebar icons / mobile link fallback; they fetch on demand
   * for notes actually opened).
   */
  async warmCitedFiles() {
    if (this.warming) return;
    this.warming = true;
    this.warmingSkipPDFs = true;
    this.warmingSkipLRU = true;
    try {
      await this.loadRenderedCache();
      // Startup already reconciled the index (see main.ts ensureCitedKeysIndex);
      // this is a cheap no-op unless the index was never built.
      if (this.citedKeysBuiltAt === 0) await this.reconcileCitedKeysIndex();

      const openPaths = new Set<string>();
      this.app.workspace.getLeavesOfType('markdown').forEach((l) => {
        const v = l.view as MarkdownView;
        if (v?.file?.path) openPaths.add(v.file.path);
      });

      const candidates: TFile[] = [];
      for (const [path, keys] of this.citedKeysByFile) {
        if (!keys.size) continue; // no citations — nothing to warm
        if (openPaths.has(path)) continue; // already open — rendered on demand
        if (this.renderedCache.has(path)) continue; // already cached
        const file = this.app.vault.getAbstractFileByPath(path);
        if (file instanceof TFile) candidates.push(file);
      }

      // Sort: most-cited first (biggest win), then render with yields.
      candidates.sort((a, b) => {
        const na = this.citedKeysByFile.get(a.path)?.size ?? 0;
        const nb = this.citedKeysByFile.get(b.path)?.size ?? 0;
        return nb - na;
      });

      for (const file of candidates) {
        try {
          const content = await this.app.vault.cachedRead(file);
          // getReferenceList persists the rendered entry itself when it
          // produces a bibliography (persistFileCache at the end of the
          // full path); LRU + PDF lookups are skipped while warming.
          await this.getReferenceList(file, content);
        } catch {
          // individual file failures shouldn't stop warming
        }
        await new Promise((r) => window.setTimeout(r, 15)); // yield to the UI
      }
      this.scheduleRenderedCacheSave();
    } finally {
      this.warming = false;
      this.warmingSkipPDFs = false;
      this.warmingSkipLRU = false;
    }
  }

  prepBibHTML(parsed: HTMLElement, file: TFile, inTooltip?: boolean) {
    if (this.plugin.settings.hideLinks) {
      parsed?.findAll('a').forEach((l) => {
        l.setAttribute('aria-label', l.innerText);
      });
    }

    if (parsed?.hasClass('csl-entry')) {
      const entry = parsed;
      parsed = createDiv();
      parsed.append(entry);
    }

    parsed?.findAll('.csl-entry').forEach((e) => {
      // Skip entries already wrapped (persisted HTML replayed from disk has
      // the full structure but no JS event handlers — bind those below).
      if (!e.parentElement?.hasClass('csl-entry-wrapper')) {
        const div = createDiv({ cls: 'csl-entry-wrapper' });
        e.parentElement.insertBefore(div, e);
        div.append(e);
      }

      if (e.dataset.citekey) {
        const citekey = e.dataset.citekey;
        if (!inTooltip) {
          e.setAttribute('aria-label', t('Click to jump to citation'));
          e.onClickEvent(() => {
            this.scrollToCitation(citekey, file).catch(console.error);
          });
          e.oncontextmenu = (evt) => {
            evt.preventDefault();
            new Menu()
              .addItem((item) =>
                item
                  .setTitle(t('Copy citekey'))
                  .setIcon('lucide-copy')
                  .onClick(() => copyTextToClipboard(`@${citekey}`))
              )
              .addItem((item) =>
                item
                  .setTitle(t('Copy reference'))
                  .setIcon('lucide-copy')
                  .onClick(() => copyElToClipboard(e))
              )
              .showAtMouseEvent(evt);
          };
        }

        // Derive the Zotero select link lazily (zero HTTP) so the button
        // shows even on a cold start before getZLinksForKeys ran — the
        // tooltip did this via getBibForCiteKey, the sidebar didn't.
        this.ensureZLink(citekey);
        const zLink = this.zCitekeyToLinks.get(citekey);
        const showPDFs = this.plugin.settings.showPdfLinks !== false;
        const zPDFLinks = showPDFs
          ? this.zCitekeyToPDFLinks.get(citekey)
          : undefined;
        const hasConflict = this.conflictKeys.has(citekey);

        // Use ZotLit's frontmatter-based note index when available; fall back
        // to filename-based detection for non-ZotLit setups.
        const litNote = getLitNoteForCitekey(citekey, file.path, this.app);
        // Show "Create literature note" whenever no note exists. Creation is
        // routed to ZotLit when the setting is on (see createLiteratureNote).
        const canCreateNote = !litNote;

        if (!litNote && !zLink && !zPDFLinks && !hasConflict && !canCreateNote) return;

        // Rebuild the button row every time: persisted HTML may carry stale
        // buttons (e.g. "Create literature note" when a note now exists, or
        // no Zotero link because the map was empty at render time).
        const wrapper = e.parentElement;
        wrapper.findAll('.sw-entry-btns').forEach((b) => b.remove());

        wrapper.createDiv({ cls: 'sw-entry-btns' }, (div) => {
          if (hasConflict) {
            div.createDiv('clickable-icon sw-conflict-icon', (div) => {
              setIcon(div, 'lucide-alert-triangle');
              div.setAttr(
                'aria-label',
                t('This entry exists in both your .bib file and Zotero. Zotero data is shown.')
              );
            });
          }
          if (litNote) {
            div.createDiv('clickable-icon', (div) => {
              setIcon(div, 'sticky-note');
              div.setAttr('aria-label', t('Open literature note'));
              div.onClickEvent((evt) => {
                const newPane = Keymap.isModEvent(evt);
                void this.app.workspace.openLinkText(litNote.linkText, file.path, newPane);
              });
            });
          } else if (canCreateNote) {
            div.createDiv('clickable-icon', (div) => {
              setIcon(div, 'lucide-file-plus');
              div.setAttr('aria-label', t('Create literature note'));
              div.onClickEvent(async () => {
                await this.createLiteratureNote(citekey, file);
              });
            });
          }
          if (zLink) {
            div.createDiv('clickable-icon', (div) => {
              setIcon(div, 'lucide-external-link');
              div.setAttr('aria-label', t('Open in Zotero'));
              div.onClickEvent(() => {
                activeWindow.open(zLink, '_blank');
              });
            });
          }
          if (zPDFLinks) {
            zPDFLinks.forEach((link) => {
              div.createDiv('clickable-icon', (div) => {
                setIcon(div, 'lucide-file-text');
                div.setAttr('aria-label', pathBasename(link));
                div.onClickEvent(() => {
                  activeWindow.open(`file://${encodeURI(link)}`, '_blank');
                });
              });
            });
          }
        });
      }
    });

    return parsed;
  }

  async scrollToCitation(citekey: string, sourceFile: TFile) {
    const escaped = citekey.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const citekeyPattern = new RegExp(`@${escaped}\\b`);
    let targetView: MarkdownView | null = null;

    this.plugin.app.workspace.getLeavesOfType('markdown').forEach((leaf) => {
      const view = leaf.view as MarkdownView;
      if (view.file === sourceFile) {
        targetView = view;
      }
    });

    if (!targetView) {
      await this.plugin.app.workspace.openLinkText(sourceFile.path, '', false);
      targetView =
        this.plugin.app.workspace.getActiveViewOfType(MarkdownView) ?? null;
    }

    if (!targetView?.editor) return;

    const editor = targetView.editor;
    const offset = editor.getValue().search(citekeyPattern);
    if (offset < 0) return;

    const pos = editor.offsetToPos(offset);
    editor.setCursor(pos);
    editor.scrollIntoView({ from: pos, to: pos }, true);
    editor.focus();
  }

  /** The BASE literature-note folder (My Library's), without a library subfolder. */
  resolveBaseNoteFolder(): string {
    const { settings } = this.plugin;
    for (const g of settings.zoteroGroups ?? []) {
      rememberLibraryName(g.id, g.name);
    }
    return resolveLiteratureNoteFolder({
      literatureNoteFolder: settings.literatureNoteFolder,
    });
  }

  /** Display name for a group library: settings, else the cached name. */
  libraryNameFor(groupID: number): string | null {
    const fromSettings = this.plugin.settings.zoteroGroups?.find(
      (g) => g.id === groupID
    )?.name;
    return libraryDisplayName(groupID, fromSettings) || null;
  }

  /**
   * The cached entry for a SPECIFIC Zotero item, by its stable key — preferring
   * the exact library copy. A duplicate citekey in another library must not
   * decide what a note renders: the note refreshes from ITS item.
   *
   * Falls back to the citekey's `bibCache` entry when the item's own library is
   * not loaded (the copy is shadowed or the library is disabled), so an update
   * still works with one library enabled.
   */
  entryForStableKey(stable: string): PartialCSLEntry | null {
    const m = /^(.*?)(?:g(\d+))?$/.exec(stable);
    const key = m?.[1] ?? stable;
    const groupID = m?.[2] ? Number(m[2]) : null;
    for (const entry of this.bibCache.values()) {
      const e = entry as { _zoteroKey?: string; groupID?: number };
      if (e?._zoteroKey !== key) continue;
      if (groupID != null && e.groupID !== groupID) continue;
      return entry;
    }
    return null;
  }

  async createLiteratureNote(
    citekey: string,
    sourceFile: TFile,
    opts: {
      open?: boolean;
      stableKey?: string;
      skipChildCache?: boolean;
      force?: boolean;
      /** Adopt an existing `@citekey.md` without asking (the review's batch). */
      forceAdopt?: boolean;
      /** The note to adopt when it is not named `@citekey.md` (another
       *  plugin's naming): the import path takes this file over and renames it,
       *  rather than writing a duplicate beside it. */
      adoptPath?: string;
    } = {}
  ): Promise<{ ok: boolean; changed: boolean }> {
    // Prefer the note's OWN item (by `zotero-key`) over the citekey slot, so a
    // duplicate citekey in another library cannot decide the render.
    const entry = (opts.stableKey
      ? this.entryForStableKey(opts.stableKey)
      : null) ?? this.bibCache.get(citekey);

    // Our own single-file template path. Falls through to the basic fallback
    // below only if the template asset is missing.
    const res = await createOrUpdateOwnNote(this.plugin, citekey, entry, sourceFile, {
      open: opts.open !== false,
      skipChildCache: opts.skipChildCache === true,
      force: opts.force === true,
      forceAdopt: opts.forceAdopt === true,
      adoptPath: opts.adoptPath,
    });
    if (res.ok) return res;
    console.warn('[sw:import] own note template unavailable; using the fallback path');

    const title = entry?.title ?? citekey;
    const year = entry?.issued?.['date-parts']?.[0]?.[0] ?? '';
    const authors: string[] = (entry?.author ?? [])
      .map((a: CSLName) => [a.family, a.given].filter(Boolean).join(', ') || a.literal || '')
      .filter(Boolean);

    // Build the stable-identity value for this note.
    // Format: ITEMKEY for My Library (groupID 1), ITEMKEYgGROUPID for group libraries.
    // Written as `sw-zotero-id` — NOT `zotero-key`, which ZotLit reserves and
    // uses to claim any note carrying it (see template/note-format.ts).
    const zoteroItemKey: string | undefined = entry?._zoteroKey;
    const groupId: number | undefined = entry?.groupID;
    let zoteroKeyField: string | null = null;
    if (zoteroItemKey) {
      zoteroKeyField =
        groupId && groupId !== 1
          ? `${zoteroItemKey}g${groupId}`
          : zoteroItemKey;
    }

    // Where the note goes (see resolveLiteratureNoteFolder).
    const folder = resolveLiteratureNoteFolder({
      literatureNoteFolder: this.plugin.settings.literatureNoteFolder,
    });
    const filename = `@${citekey}.md`;
    const notePath = folder ? normalizePath(`${folder}/${filename}`) : filename;

    if (await this.app.vault.adapter.exists(notePath)) {
      await this.app.workspace.openLinkText(notePath, sourceFile.path, true);
      return { ok: true, changed: false };
    }

    const lines = [
      '---',
      `citekey: ${citekey}`,
      ...(zoteroKeyField ? [`sw-zotero-id: ${zoteroKeyField}`] : []),
      `title: "${title.replace(/"/g, '\\"')}"`,
      `year: ${year}`,
      ...(authors.length
        ? [`authors:`, ...authors.map((a) => `  - "${a}"`)]
        : []),
      '---',
    ];

    const content = `${lines.join('\n')}\n\n# ${title}\n\n`;

    if (folder && !(await this.app.vault.adapter.exists(normalizePath(folder)))) {
      await this.app.vault.adapter.mkdir(normalizePath(folder));
    }

    await this.app.vault.create(notePath, content);
    await this.app.workspace.openLinkText(notePath, sourceFile.path, true);
    return { ok: true, changed: true };
  }

  /**
   * Quietly create the literature note for `citekey` when none exists yet.
   *
   * Used by the "Insert literature notes for linked citations" setting (both
   * the insertion path and the resolve sweep): the note must appear WITHOUT
   * stealing focus (ZotLit's protocol path opens a tab, so the ZotLit route
   * goes through the non-opening bulk API). Returns true when a note was
   * created.
   */
  async ensureLitNoteForCitekey(
    citekey: string,
    sourceFile: TFile
  ): Promise<boolean> {
    const entry = this.bibCache.get(citekey);
    if (!entry) return false;
    // Re-check here too: the caller checks, but a concurrent path may have
    // created the note in between.
    if (getLitNoteForCitekey(citekey, sourceFile.path, this.app)) return false;

    const res = await createOrUpdateOwnNote(
      this.plugin,
      citekey,
      entry,
      sourceFile,
      { open: false }
    );
    return res.ok;
  }

  /** Linked citekeys already swept this session, so a render never loops. */
  private linkedNoteSweepAttempted = new Set<string>();

  /**
   * Create missing literature notes for the LINKED citations in `content`
   * ("Ensure literature notes exist for all linked citations").
   *
   * Bounded to ONE note and de-duplicated per session, so it never turns into a
   * vault-wide scan. Non-blocking: the caller fires it without awaiting.
   * Returns the number of notes created.
   */
  async ensureLinkedNotesForFile(file: TFile, content: string): Promise<number> {
    const keys = linkedCitekeysIn(content);
    if (!keys.length) return 0;
    let created = 0;
    for (const key of keys) {
      if (this.linkedNoteSweepAttempted.has(key)) continue;
      this.linkedNoteSweepAttempted.add(key);
      if (getLitNoteForCitekey(key, file.path, this.app)) continue;
      if (!this.bibCache.has(key)) continue;
      try {
        if (await this.ensureLitNoteForCitekey(key, file)) created++;
      } catch (e) {
        console.warn(
          '[sw:notes] could not create note for linked citation',
          key,
          e
        );
      }
    }
    if (created) void this.plugin?.processReferences();
    return created;
  }

  /**
   * True when a file belongs to the user-configured citation-index scope.
   *
   * The user names folders with glob patterns in settings: an include list
   * (empty = every folder) and an exclude list (always wins). The patterns are
   * matched against every ancestor folder of the note, so `_7 Sources` covers
   * the whole tree under it while `_*` covers a top-level `_1 General/…` folder.
   * The compiled scope is cached and only rebuilt when the settings change.
   */
  isIndexablePath(p: string): boolean {
    const settings = this.plugin?.settings;
    const include = settings?.citationIndexInclude ?? '';
    const exclude = settings?.citationIndexExclude ?? '';
    const key = `${include}\u0001${exclude}`;
    if (!this.indexScope || key !== this.indexScopeKey) {
      this.indexScope = new IndexScope(include, exclude);
      this.indexScopeKey = key;
    }
    return this.indexScope.matches(p);
  }

  /**
   * Forget the citation index so the next reconcile scans the whole (in-scope)
   * vault again. Needed when the scope settings change: files that were out of
   * scope before have no entries and must be read once even though their mtimes
   * are older than the watermark.
   */
  resetCitationIndex(): void {
    this.citedKeysByFile.clear();
    this.citedKeysBuiltAt = 0;
    this.indexMdCount = 0;
    this.citedKeysIndexDirty = true;
    // Allow the empty, watermark-0 index to be persisted so a restart rebuilds
    // from scratch instead of trusting the previous scope's disk index.
    this.citationIndexForcePersist = true;
  }

  /**
   * Parse ONE file and record its cited citekeys in the index. Files with no
   * citations are removed rather than stored as empty sets, so the in-memory
   * index holds only cited notes (matching what `serializeCitedKeysIndex`
   * persists) and warm-up never walks the whole vault.
   */
  private async indexFileCitekeys(file: TFile) {
    if (!this.isIndexablePath(file.path)) return;
    const keys = await this.citekeysInFile(file);
    if (keys.size) this.citedKeysByFile.set(file.path, keys);
    else this.citedKeysByFile.delete(file.path);
    this.citedKeysIndexDirty = true;
  }

  /**
   * Citekeys in a single file's content, WITHOUT the `_N*` indexable-path
   * filter. Used whenever a specific file is the explicit target (the import
   * flow writes notes to the vault root; the "current note" command can be run
   * on any note) — the path-filtered index would otherwise report "no
   * citations" for those files and create no literature notes.
   */
  private async citekeysInFile(file: TFile): Promise<Set<string>> {
    const keys = new Set<string>();
    try {
      const content = await this.app.vault.read(file);
      // Never count YAML links as citations: author pages deliberately put
      // `[[@citekey]]` in `related`, and that must not trigger note imports.
      const body = bodyWithoutFrontmatter(content);
      const segs = getCitationSegments(body, false, true);
      for (const g of segs) {
        for (const s of g) {
          if (s.type === SegmentType.key) keys.add(s.val);
        }
      }
    } catch {
      // unreadable — treat as no citations
    }
    return keys;
  }

  /**
   * Bring the index in line with the vault without re-reading unchanged files.
   *
   * The index records a scan watermark (`citedKeysBuiltAt`). On startup every
   * indexable file whose mtime is newer than the watermark is read; files at
   * or below it are trusted from the persisted index; entries for paths that
   * no longer exist are dropped. A watermark of 0 (no persisted index, or a
   * v1 index with no watermark) makes the first pass read everything once.
   *
   * This replaces the old "rebuild when the file count changed" check, which
   * re-read the entire vault (10k+ notes) on nearly every startup whenever a
   * single note had been added or removed.
   *
   * Returns the number of files actually read.
   */
  async reconcileCitedKeysIndex(): Promise<number> {
    // Share one pass across concurrent startup callers.
    if (this.citedKeysReconcile !== null) return this.citedKeysReconcile;
    this.citedKeysReconcile = this.doReconcileCitedKeysIndex().finally(() => {
      this.citedKeysReconcile = null;
    });
    return this.citedKeysReconcile;
  }

  private async doReconcileCitedKeysIndex(): Promise<number> {
    // Capture the watermark BEFORE scanning: a file edited while this pass is
    // running gets an mtime later than `scanStart`, so it is re-read next time
    // rather than being wrongly trusted.
    const scanStart = Date.now();
    const watermark = this.citedKeysBuiltAt;

    const files = this.app.vault
      .getMarkdownFiles()
      .filter((f) => this.isIndexablePath(f.path));
    this.indexMdCount = files.length;

    const present = new Set<string>();
    let read = 0;
    let visited = 0;
    for (const f of files) {
      present.add(f.path);
      // Trusted: scanned at or before the watermark and unchanged since. A
      // missing/zero mtime is treated as "changed" so the file is still read.
      const mtime = f.stat?.mtime ?? 0;
      if (mtime !== 0 && mtime <= watermark) continue;
      await this.indexFileCitekeys(f);
      read++;
      // Yield every so often so a large first scan never freezes the UI.
      if (++visited % 50 === 0) {
        await new Promise((resolve) => window.setTimeout(resolve, 0));
      }
    }

    // Drop files deleted/renamed away while Obsidian was closed.
    let dropped = 0;
    for (const p of [...this.citedKeysByFile.keys()]) {
      if (present.has(p)) continue;
      this.citedKeysByFile.delete(p);
      dropped++;
    }

    this.citedKeysBuiltAt = scanStart;
    if (read > 0 || dropped > 0) this.citedKeysIndexDirty = true;
    if (read > 0) {
      debugLog(`[sw:index] reconciled citation index: ${read} file(s) read of ${files.length}`);
    }
    return read;
  }

  /** Update the index for a changed/created/renamed file. */
  async updateCitedKeysIndex(file: TFile) {
    if (!this.isIndexablePath(file.path)) return;
    await this.indexFileCitekeys(file);
  }

  /** Remove a deleted file from the index. */
  removeFromCitedKeysIndex(path: string) {
    if (this.citedKeysByFile.delete(path)) this.citedKeysIndexDirty = true;
  }

  /** All citekeys cited anywhere in the indexed folders. */
  getCitedKeys(): Set<string> {
    const out = new Set<string>();
    for (const keys of this.citedKeysByFile.values()) {
      for (const k of keys) out.add(k);
    }
    return out;
  }

  /** Serialize the index for persistence: {version, mdCount, builtAt, files}. */
  serializeCitedKeysIndex(): {
    version: number;
    mdCount: number;
    builtAt: number;
    files: Record<string, string[]>;
  } {
    const files: Record<string, string[]> = {};
    for (const [p, keys] of this.citedKeysByFile) {
      if (keys.size) files[p] = [...keys];
    }
    return {
      version: CITED_KEYS_INDEX_VERSION,
      mdCount: this.indexMdCount,
      builtAt: this.citedKeysBuiltAt,
      files,
    };
  }

  /** Restore a previously persisted index. */
  deserializeCitedKeysIndex(
    data:
      | {
          version?: number;
          mdCount?: number;
          builtAt?: number;
          files?: Record<string, string[]>;
        }
      | null
      | undefined
  ) {
    this.citedKeysByFile.clear();
    if (data?.files) {
      for (const [p, keys] of Object.entries(data.files)) {
        this.citedKeysByFile.set(p, new Set(keys));
      }
    }
    this.indexMdCount = data?.mdCount ?? 0;
    // Only a v2 index carries a trustworthy watermark. A v1 index (or a
    // version mismatch) leaves it 0, forcing one full scan on the next
    // reconcile, after which it is persisted as v2.
    this.citedKeysBuiltAt =
      data?.version === CITED_KEYS_INDEX_VERSION ? data.builtAt ?? 0 : 0;
  }

  // ── persistent rendered-citation cache ────────────────────────────────────

  private renderedCachePath() {
    return normalizePath(`${SW_CACHE_DIR}/rendered-citations.json`);
  }

  /** Load the persistent rendered-citation cache from disk (once). */
  async loadRenderedCache() {
    if (this.renderedCacheLoaded) return;
    this.renderedCacheLoaded = true;
    try {
      const raw = await this.app.vault.adapter.read(this.renderedCachePath());
      const data = JSON.parse(raw) as CacheFile;
      // Bump RENDER_CACHE_VERSION whenever rendering behaviour changes
      // (parser fixes, CSL changes, …): a mismatched persisted cache is
      // discarded so every note re-renders with the new code instead of
      // serving stale citations from before the fix.
      if (data?.version !== RENDER_CACHE_VERSION) return;
      if (data?.notes && typeof data.notes === 'object') {
        for (const [p, v] of Object.entries(data.notes)) {
          this.renderedCache.set(p, v as PersistedNoteCache);
        }
      }
    } catch {
      // no cache yet — first run populates it
    }
  }

  /** Persist the rendered-citation cache (debounced by caller). */
  async saveRenderedCache() {
    if (!this.renderedCacheDirty) return;
    const notes: Record<string, PersistedNoteCache> = {};
    for (const [p, v] of this.renderedCache) notes[p] = v;
    try {
      const dir = normalizePath(SW_CACHE_DIR);
      if (!(await this.app.vault.adapter.exists(dir))) {
        await this.app.vault.adapter.mkdir(dir);
      }
      await this.app.vault.adapter.write(
        this.renderedCachePath(),
        JSON.stringify({ version: RENDER_CACHE_VERSION, notes })
      );
      this.renderedCacheDirty = false;
    } catch (e) {
      console.warn('[lc] saveRenderedCache: error', e);
    }
  }

  /**
   * Compute a cache hash for a note: content + scoped settings (style/lang/
   * bibliography) + plugin CSL style/lang + a .bib source fingerprint.
   * Zotero entry changes are NOT included here — they are tracked per-key via
   * `_version` (see `entryVersionsMatch`), so editing one entry only
   * invalidates notes that cite it, not every note in the vault.
   */
  private noteCacheHash(
    file: TFile,
    content: string,
    settings: ScopedSettings | null
  ): string {
    const plugin = this.plugin.settings;
    const bibFp = this.bibSourceKeys.size
      ? `bib:${this.bibSourceKeys.size}`
      : '';
    return fastHash(
      [
        content,
        settings?.style ?? '',
        settings?.lang ?? '',
        settings?.bibliography?.join('|') ?? '',
        // EVERY input the engine is built from must be here, or a change to it
        // replays a stale render. `cslStylePath` (the custom-style field and
        // "Browse Zotero styles…") is as much a style input as `cslStyleURL`.
        plugin.cslStyleURL ?? '',
        plugin.cslStylePath ?? '',
        plugin.cslLang ?? '',
        bibFp,
        `e:${this.bibEpoch}`,
      ].join('\u0001')
    );
  }

  /** Current Zotero library version (0 when unknown / not configured). */
  private currentLibraryVersion(): number {
    const groups = this.plugin?.settings?.zoteroGroups;
    if (!groups?.length) return 0;
    return groups.reduce(
      (acc, g) => Math.max(acc, g.libraryVersion ?? 0),
      0
    );
  }

  /** True when every key in `persisted` still has the Zotero item version it
   *  had when the note was rendered. .bib-sourced keys (no `_version`) always
   *  match here — the .bib fingerprint in the content hash covers them.
   *
   *  If the whole-library version is unchanged since the render, no item can
   *  have changed → replay (covers caches written before per-key _version
   *  existed, where all per-key versions are missing). */
  private entryVersionsMatch(
    persisted: PersistedNoteCache,
    bibCache: Map<string, PartialCSLEntry>
  ): boolean {
    if (persisted.libraryVersion === this.currentLibraryVersion()) {
      return true;
    }
    for (const key of persisted.keys) {
      const prev = persisted.versions[key];
      const cur = bibCache.get(key)?._version;
      if (prev !== cur) return false;
    }
    return true;
  }

  /** Author names + issued year of an entry — the fields that drive citation
   *  disambiguation. If they're unchanged for a changed entry, no OTHER
   *  citation in the note can change either. */
  private authorYearFingerprint(entry?: PartialCSLEntry): string {
    if (!entry) return '';
    const names = (entry.author ?? [])
      .map((n) => `${n.family ?? ''} ${n.given ?? ''} ${n.literal ?? ''}`)
      .join('|');
    const year =
      entry.issued?.['date-parts']?.[0]?.[0] ?? '';
    return fastHash(`${names}\u0001${year}`);
  }

  /** Keys whose Zotero version differs from the cached render, plus whether
   *  EVERY changed key kept its author+year. If author+year are all stable,
   *  the note's inline citations are provably identical (disambiguation
   *  depends only on author/year) and only the bibliography must re-render.
   *  When the whole-library version is unchanged, no keys changed at all. */
  private changedKeyStatus(
    persisted: PersistedNoteCache,
    bibCache: Map<string, PartialCSLEntry>
  ): { changed: string[]; allAuthorYearStable: boolean } {
    if (persisted.libraryVersion === this.currentLibraryVersion()) {
      return { changed: [], allAuthorYearStable: true };
    }
    const changed: string[] = [];
    let allStable = true;
    for (const key of persisted.keys) {
      const prev = persisted.versions[key];
      const cur = bibCache.get(key)?._version;
      if (prev !== cur) {
        changed.push(key);
        if (
          persisted.authorYearFp[key] !==
          this.authorYearFingerprint(bibCache.get(key))
        ) {
          allStable = false;
        }
      }
    }
    return { changed, allAuthorYearStable: allStable };
  }

  /** Build a FileCache from a persisted entry (no citeproc re-render).
   *  `source` may be omitted — it is only used to reuse a loaded CSL engine
   *  across renders; a falsy source simply forces a fresh engine load on the
   *  next real render. */
  private fileCacheFromPersisted(
    file: TFile,
    entry: PersistedNoteCache,
    source?: FileCache['source']
  ): FileCache {
    // Re-hydrate event handlers on the persisted bibliography: outerHTML
    // serializes structure but NOT JS handlers, so replayed sidebar/tooltip
    // entries were dead (click did nothing). prepBibHTML now skips re-wrapping
    // already-wrapped entries, re-attaches click/context handlers, and
    // rebuilds the button row from current state (lit note, Zotero link, PDFs).
    let bib: HTMLElement | null = null;
    if (entry.bibHtml) {
      bib = new DOMParser().parseFromString(entry.bibHtml, 'text/html').body
        .firstElementChild as HTMLElement;
      if (bib) {
        try {
          bib = this.prepBibHTML(bib, file);
        } catch {
          // if binding fails, keep the plain persisted HTML
        }
      }
    }
    return {
      keys: new Set(entry.keys),
      resolvedKeys: new Set(entry.resolvedKeys),
      unresolvedKeys: new Set(entry.unresolvedKeys),
      globalOnlyKeys: new Set(entry.globalOnlyKeys),
      bib,
      citations: entry.citations,
      citeBibMap: new Map(Object.entries(entry.citeBibMap ?? {})),
      settings: getScopedSettings(file, this.app),
      source,
    };
  }

  /** Store a FileCache into the persistent cache (marks dirty). */
  private persistFileCache(file: TFile, cache: FileCache, hash: string) {
    const versions: Record<string, number | undefined> = {};
    const authorYearFp: Record<string, string> = {};
    const srcBibCache = cache.source?.bibCache;
    for (const key of cache.keys) {
      const entry = srcBibCache?.get(key);
      versions[key] = entry?._version;
      authorYearFp[key] = this.authorYearFingerprint(entry);
    }
    this.renderedCache.set(file.path, {
      contentHash: hash,
      mtime: file.stat?.mtime ?? 0,
      libraryVersion: this.currentLibraryVersion(),
      keys: [...cache.keys],
      resolvedKeys: [...cache.resolvedKeys],
      unresolvedKeys: [...cache.unresolvedKeys],
      globalOnlyKeys: [...cache.globalOnlyKeys],
      versions,
      authorYearFp,
      bibHtml: cache.bib?.outerHTML ?? null,
      citations: cache.citations,
      citeBibMap: Object.fromEntries(cache.citeBibMap),
    });
    this.renderedCacheDirty = true;
    // Schedule a flush from here — NOT only from file events — so that merely
    // opening/rendering a note persists the cache even if no file is ever
    // modified. Without this, a restart right after reading notes finds an
    // empty on-disk cache and gets no speedup.
    this.scheduleRenderedCacheSave();
  }

  /** Debounced save of the rendered cache (2.5 s after the last write). */
  private scheduleRenderedCacheSave = debounce(() => {
    void this.saveRenderedCache();
  }, 2500);

  /**
   * Collect citekeys cited across the vault (or just one note) and create
   * literature notes for those without one. Uses ZotLit's BATCH import
   * (no tabs opened) when available; falls back to per-note protocol create.
   * Returns { created, missing }.
   * @param onProgress optional (done, total) callback for a progress display.
   */
  async createMissingLitNotes(
    opts: {
      file?: TFile | null;
      allVault?: boolean;
    } = {},
    onProgress?: (done: number, total: number) => void
  ) {
    const citekeys = new Set<string>();

    if (opts.file) {
      // Current note: index (or re-index) just this file — then read its keys
      // directly too, so a note OUTSIDE the `_N*` folders is still handled.
      await this.indexFileCitekeys(opts.file);
      (await this.citekeysInFile(opts.file)).forEach((k) => citekeys.add(k));
    } else if (opts.allVault) {
      // Vault-wide: use the maintained index. Reconcile first (cheap — only
      // new/changed files are read) so notes added or edited while Obsidian
      // was closed are included, then read the aggregate.
      await this.reconcileCitedKeysIndex();
      for (const k of this.getCitedKeys()) citekeys.add(k);
    } else {
      // default: active note
      const view = this.app.workspace.getActiveViewOfType(MarkdownView);
      if (view?.file) {
        await this.indexFileCitekeys(view.file);
        (await this.citekeysInFile(view.file)).forEach((k) => citekeys.add(k));
      }
    }

    const sourcePath = opts.file?.path ?? this.app.workspace.getActiveFile()?.path ?? '';
    const missing: string[] = [];
    for (const key of citekeys) {
      const exists = getLitNoteForCitekey(key, sourcePath, this.app);
      if (exists) continue;
      missing.push(key);
    }
    if (!missing.length) return { created: 0, missing, missingKeys: missing };

    // Build {indexedKey, itemID?, entry?} refs from the bib cache.
    const refs: { indexedKey: string; itemID?: number; entry?: PartialCSLEntry }[] = [];
    for (const key of missing) {
      const entry = this.bibCache.get(key);
      const zoteroItemKey: string | undefined = entry?._zoteroKey;
      const groupId: number | undefined = entry?.groupID;
      if (!zoteroItemKey) continue;
      const indexedKey =
        groupId && groupId !== 1
          ? `${zoteroItemKey}g${groupId}`
          : zoteroItemKey;
      refs.push({ indexedKey, entry });
    }
    if (!refs.length) {
      // No Zotero item keys resolvable — still attempt the plugin's own path
      // (createLiteratureNote falls back from ZotLit to the plugin template).
      let created = 0;
      const sourceFile =
        opts.file ?? this.app.workspace.getActiveFile() ?? this.app.vault.getMarkdownFiles()[0];
      if (sourceFile) {
        for (const key of missing) {
          if (getLitNoteForCitekey(key, sourcePath, this.app)) continue;
          await this.createLiteratureNote(key, sourceFile, { open: false });
          created++;
          onProgress?.(created, missing.length);
          await new Promise((r) => window.setTimeout(r, 250));
        }
      }
      return { created, missing: [], missingKeys: missing };
    }

    let created = 0;

    // Create any missing notes (re-checking existence so a note a concurrent
    // path created isn't re-opened).
    const sourceFile =
      opts.file ??
      this.app.workspace.getActiveFile() ??
      this.app.vault.getMarkdownFiles()[0];
    const total = missing.length;
    for (const key of missing) {
      if (!sourceFile) break;
      if (getLitNoteForCitekey(key, sourcePath, this.app)) continue;
      await this.createLiteratureNote(key, sourceFile, { open: false });
      created++;
      onProgress?.(created, total);
      await new Promise((r) => window.setTimeout(r, 250));
    }
    return { created, missing: refs.map((r) => r.indexedKey), missingKeys: missing };
  }

  dispatchResult(file: TFile, result: FileCache, hash?: string) {
    // If this exact content hash was already rendered, the current DOM shows
    // the cached citations already — re-dispatching would force Obsidian to
    // re-render the whole note for no change (very slow on long notes).
    if (hash && this.dispatchedHashes.get(file.path) === hash) {
      return;
    }
    if (hash) this.dispatchedHashes.set(file.path, hash);

    this.app.workspace.getLeavesOfType('markdown').forEach((l) => {
      const view = l.view as MarkdownView;
      if (view.file === file) {
        const previewMode = (view as MarkdownView & { previewMode?: PreviewModeLike })
          .previewMode;
        const renderer = previewMode?.renderer;
        if (renderer) {
          renderer.lastText = null;
          for (const section of renderer.sections) {
            if (
              !section.el.hasClass('mod-header') &&
              !section.el.hasClass('mod-footer')
            ) {
              section.rendered = false;
              section.el.empty();
            }
          }
          renderer.queueRender();
        } else if (typeof previewMode?.rerender === 'function') {
          previewMode.rerender(true);
        } else if (typeof (view as MarkdownView & { onMarkdownFold?: () => void }).onMarkdownFold === 'function') {
          (view as MarkdownView & { onMarkdownFold?: () => void }).onMarkdownFold();
        }

        // Do NOT dispatch to CodeMirror while the citation popup is open: the
        // background re-render (typing -> modify -> processReferences) fires a
        // CM transaction ~150 ms after the last keystroke, and that transaction
        // DISMISSES the popup — which is why a search appeared to "time out"
        // while you were reading it. The dispatch is deferred to the next edit
        // after the popup closes.
        const suggestOpen =
          typeof this.plugin.isCitationSuggestOpen === 'function'
            ? this.plugin.isCitationSuggestOpen()
            : false;
        const cm = (view.editor as unknown as { cm: EditorView }).cm;
        if (!suggestOpen && cm.dispatch) {
          cm.dispatch({
            effects: [setCiteKeyCache.of(result)],
          });
          // Obsidian 1.13.x / CM: replace-widgets added when the citation
          // cache lands are not painted until a later transaction (cursor
          // move/scroll) forces a re-render — citations stay invisible.
          // This runs OUTSIDE the CM update cycle (async code, not inside a
          // plugin update()), so a follow-up dispatch is legal. Re-applying
          // the current selection forces CM to re-render the viewport and
          // draw the newly-added replace-widgets.
          const sel = cm.state.selection.main;
          cm.dispatch({
            selection: { anchor: sel.anchor, head: sel.head },
            effects: [],
          });
          cm.requestMeasure();
        }
      }
    });
  }

  private updateScopedWatchedBibPaths(file: TFile, settings: ScopedSettings | null) {
    const paths = new Set<string>();

    if (settings?.bibliography?.length) {
      for (const scopedBibPath of settings.bibliography) {
        if (!isAbsolutePath(scopedBibPath)) {
          paths.add(normalizePath(scopedBibPath));
        }
      }
    }

    if (paths.size) {
      this.scopedWatchedBibPaths.set(file.path, paths);
    } else {
      this.scopedWatchedBibPaths.delete(file.path);
    }

    this.rebuildWatchedBibPaths();
  }

  private rebuildWatchedBibPaths() {
    this.watchedBibPaths.clear();

    for (const path of this.globalWatchedBibPaths) {
      this.watchedBibPaths.add(path);
    }

    for (const paths of this.scopedWatchedBibPaths.values()) {
      for (const path of paths) {
        this.watchedBibPaths.add(path);
      }
    }
  }

  /** Synchronous first-paint validity check for a persisted entry:
   *  content unchanged (mtime within tolerance) + library unchanged. No file
   *  read, no engine. Old-format entries (no mtime/libraryVersion fields)
   *  fall back to the per-key version check — which matches when versions are
   *  absent on both sides (pre-_version caches). */
  private persistedEntryIsCurrent(
    file: TFile,
    entry: PersistedNoteCache
  ): boolean {
    // mtime changed → content edited since the cache was written. Allow a
    // small window: Obsidian's stat mtime can jitter by a millisecond or two
    // between reads (filesystem precision, watcher-touched writes), and a 1ms
    // difference must not invalidate an otherwise-valid cached render.
    if (entry.mtime && file.stat?.mtime) {
      const MTIME_TOLERANCE_MS = 5000;
      if (Math.abs(entry.mtime - file.stat.mtime) > MTIME_TOLERANCE_MS) {
        return false;
      }
    }
    // Library version changed → some item may have changed → re-render.
    if (entry.libraryVersion !== this.currentLibraryVersion()) {
      // New-format entries: strict. Old-format (no libraryVersion): fall
      // back to per-key versions, which all match when both sides lack
      // _version (pre-migration caches).
      if (entry.libraryVersion !== undefined) return false;
      for (const key of entry.keys) {
        const prev = entry.versions[key];
        const cur = this.bibCache.get(key)?._version;
        if (prev !== cur) return false;
      }
    }
    return true;
  }

  /** The render cache for a path, hydrating from the persisted cache on
   *  first access. The postprocessor + CM field call this synchronously on
   *  every render, so a note opens ALREADY formatted when its persisted
   *  entry is still current (mtime + library version unchanged) — no raw
   *  [@key] flash, no forced re-render. */
  getCacheForPath(filePath: string) {
    const file = this.app.vault.getAbstractFileByPath(filePath);
    if (file && file instanceof TFile && this.fileCache.has(file)) {
      const cache = this.fileCache.get(file);
      return cache;
    }

    if (file instanceof TFile) {
      const entry = this.renderedCache.get(file.path);
      if (entry && this.persistedEntryIsCurrent(file, entry)) {
        const result = this.fileCacheFromPersisted(file, entry);
        this.fileCache.set(file, result);
        this.hydratedPaths.add(file.path);
        this.dispatchedHashes.set(file.path, entry.contentHash);
        return result;
      }
    }

    return null;
  }

  getResolution(filePath: string, key: string) {
    const file = this.app.vault.getAbstractFileByPath(filePath);
    if (file && file instanceof TFile && this.fileCache.has(file)) {
      const cache = this.fileCache.get(file);
      return {
        isResolved: cache.resolvedKeys.has(key),
        isUnresolved: cache.unresolvedKeys.has(key),
      };
    }

    return {
      isResolved: false,
      isUnresolved: false,
    };
  }

  getCitationsForSection(filePath: string, lineStart: number, lineEnd: number) {
    const file = this.app.vault.getAbstractFileByPath(filePath);
    if (file && file instanceof TFile && this.fileCache.has(file)) {
      const cache = this.fileCache.get(file);
      const mCache = this.app.metadataCache.getCache(filePath);

      // Prefer an EXACT metadataCache section match (fast path). Obsidian's
      // getSectionInfo(el) and metadataCache.sections can disagree on the
      // section's end line (esp. inside callouts, lists, or adjacent
      // paragraphs), so fall back to the section whose line range CONTAINS
      // the requested one, then to any section overlapping lineStart.
      const exact = mCache.sections?.find(
        (s) =>
          s.position.start.line === lineStart && s.position.end.line === lineEnd
      );
      const containing = !exact
        ? mCache.sections?.find(
            (s) =>
              s.position.start.line <= lineStart && s.position.end.line >= lineEnd
          )
        : undefined;
      const overlapping = !exact && !containing
        ? mCache.sections?.find(
            (s) =>
              (s.position.start.line <= lineStart && s.position.end.line >= lineStart) ||
              (s.position.start.line <= lineEnd && s.position.end.line >= lineEnd)
          )
        : undefined;

      const section = exact ?? containing ?? overlapping;
      if (!section) return [];

      const startOffset = section.position.start.offset;
      const endOffset = section.position.end.offset;

      const cites = cache.citations.filter(
        (c) => c.from >= startOffset && c.to <= endOffset
      );
      return cites;
    }

    return [];
  }
}
