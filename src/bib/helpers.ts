import { DataAdapter, FileSystemAdapter, normalizePath, requestUrl } from 'obsidian';
import { debugLog, SW_CACHE_DIR } from 'src/helpers';
import { CSLList, PartialCSLEntry } from './types';
import { parseBibFile } from './bibtex';
import { bibToCSLViaPandoc } from './pandoc';
export { zoteroItemToCSL } from './zotero-csl';

/**
 * A stored CSL entry: the shared shape, indexable because the creator-role keys
 * (`author`, `editor`, …) are chosen at runtime. (Distinct from
 * `template/context`'s `CachedEntry`, which is the note-template view of one.)
 */
type StoredCSLEntry = PartialCSLEntry & Record<string, unknown>;

/** A CSL entry as Better BibTeX returns it — `citekey`/`key` ride along. */
type BbtCslEntry = StoredCSLEntry & {
  citekey?: string;
  'citation-key'?: string;
  key?: string;
};

/**
 * The vault adapter, captured when the plugin loads.
 *
 * These are module-level helpers with no plugin reference of their own, and the
 * directory review asks that they reach the vault through the plugin rather than
 * the global `app`. The plugin hands the adapter over once, in `onload`.
 */
let vaultAdapterRef: DataAdapter | null = null;

/** Called once from `ReferenceList.onload`, before any bibliography work. */
export function useVaultAdapter(adapter: DataAdapter): void {
  vaultAdapterRef = adapter;
}

function vaultAdapter(): DataAdapter {
  if (!vaultAdapterRef) {
    throw new Error('ScholarWeft: the vault adapter has not been set yet.');
  }
  return vaultAdapterRef;
}

/** The adapter handed over by `useVaultAdapter`, for callers that need it too. */
export function currentVaultAdapter(): DataAdapter {
  return vaultAdapter();
}

export const DEFAULT_ZOTERO_PORT = '23119';

// ─── Path utilities (replaces node:path) ────────────────────────────────────

export function isAbsolutePath(p: string): boolean {
  return p.startsWith('/') || /^[A-Za-z]:[\\/]/.test(p);
}

export function pathBasename(p: string): string {
  return p.replace(/\\/g, '/').split('/').pop() ?? p;
}

// ─── Vault adapter helpers ───────────────────────────────────────────────────

async function ensureVaultDir(vaultRelPath: string): Promise<void> {
  if (!(await vaultAdapter().exists(vaultRelPath))) {
    await vaultAdapter().mkdir(vaultRelPath);
  }
}

// Read a file from disk. Handles both absolute paths (desktop) and
// vault-relative paths (cross-platform).
async function readFileText(filePath: string): Promise<string> {
  if (isAbsolutePath(filePath)) {
    // FileSystemAdapter.readLocalFile works for any absolute path on desktop.
    const buffer = await FileSystemAdapter.readLocalFile(filePath);
    return new TextDecoder('utf-8').decode(buffer);
  }
  return vaultAdapter().read(normalizePath(filePath));
}

// ─── Bibliography file resolution ───────────────────────────────────────────

/**
 * Resolve a stored bibliography path to a form we can read, trying both
 * absolute and vault-relative forms so the plugin survives a vault move or an
 * absolute path that is really inside the vault.
 *
 * Resolution order:
 *  1. Absolute path inside vault → return vault-relative form (more portable).
 *  2. Absolute path outside vault → return as-is.
 *  3. Vault-relative path that exists → return normalized.
 *  4. Vault-relative path missing → try prepending the vault root (absolute).
 *
 * The returned path may differ from the input; callers that want to persist
 * the canonical form should compare the two and save if different.
 */
export async function getBibPath(bibPath: string): Promise<string> {
  const adapter = vaultAdapter();
  // getBasePath() is only available on desktop (FileSystemAdapter).
  const vaultBase: string | undefined =
    typeof (adapter as FileSystemAdapter).getBasePath === 'function'
      ? (adapter as FileSystemAdapter).getBasePath()
      : undefined;
  const fwd = (p: string) => p.replace(/\\/g, '/'); // normalise Windows separators

  if (isAbsolutePath(bibPath)) {
    // If the file lives inside the vault, prefer the portable vault-relative form.
    if (vaultBase) {
      const absForward = fwd(bibPath);
      const baseForward = fwd(vaultBase).replace(/\/+$/, '');
      if (absForward.startsWith(baseForward + '/')) {
        const rel = normalizePath(absForward.slice(baseForward.length + 1));
        if (await adapter.exists(rel)) return rel;
        // File should be here but isn't — fall through to use the absolute path
        // so the subsequent read surfaces a meaningful OS-level error.
      }
    }
    // Outside vault, or vault base not available (mobile) — return as-is.
    return bibPath;
  }

  // Vault-relative path.
  const normalized = normalizePath(bibPath);
  if (await adapter.exists(normalized)) return normalized;

  // Fallback: prepend vault root in case the path is correct but the vault
  // has moved to a new location since the setting was saved.
  if (vaultBase) {
    return fwd(vaultBase).replace(/\/+$/, '') + '/' + fwd(bibPath);
    // readFileText will surface a clear error if this also fails to exist.
  }

  throw new Error(
    `scholar-weft: cannot find bibliography file "${bibPath}". ` +
      'Provide an absolute path or a path relative to the vault root.'
  );
}

export async function bibToCSL(
  bibPath: string,
  pathToPandoc?: string
): Promise<PartialCSLEntry[]> {
  const resolved = await getBibPath(bibPath);
  const ext = (resolved.split('.').pop() ?? '').toLowerCase();

  // Use Pandoc when configured (desktop opt-in) for .bib/.yaml files.
  // Falls back to the JS parser if Pandoc fails so existing configs keep working.
  if (pathToPandoc && (ext === 'bib' || ext === 'yaml' || ext === 'yml')) {
    try {
      // Pandoc runs from its own working directory, so it can't resolve
      // vault-relative paths. Always pass an absolute path.
      let pandocPath = resolved;
      if (!isAbsolutePath(pandocPath)) {
        const vaultBase: string | undefined =
          typeof (vaultAdapter() as FileSystemAdapter).getBasePath === 'function'
            ? ((vaultAdapter() as FileSystemAdapter).getBasePath())
            : undefined;
        if (vaultBase) {
          pandocPath = vaultBase.replace(/\/+$/, '').replace(/\\/g, '/') +
            '/' + pandocPath.replace(/\\/g, '/');
        }
      }
      return await bibToCSLViaPandoc(pandocPath, pathToPandoc);
    } catch (e) {
      console.warn(
        'scholar-weft: Pandoc failed, falling back to JS parser:',
        e
      );
    }
  }

  const raw = await readFileText(resolved);
  return parseBibFile(raw, resolved);
}

export async function bibPathsToCSL(
  bibPaths: string[],
  pathToPandoc?: string
): Promise<PartialCSLEntry[]> {
  const resolved = await Promise.all(bibPaths.map((path) => getBibPath(path)));
  const ext = (path: string) => (path.split('.').pop() ?? '').toLowerCase();
  const allBib = resolved.every((path) => ['bib', 'bibtex'].includes(ext(path)));

  if (allBib) {
    const raw = (await Promise.all(resolved.map(readFileText))).join('\n\n');
    return parseBibFile(raw, resolved[0]);
  }

  const entries: PartialCSLEntry[] = [];
  for (const bibPath of bibPaths) {
    entries.push(...(await bibToCSL(bibPath, pathToPandoc)));
  }
  return entries;
}

// ─── CSL locale + style caching ─────────────────────────────────────────────

const CACHE_DIR = normalizePath(SW_CACHE_DIR);

export async function getCSLLocale(
  localeCache: Map<string, string>,
  _cacheDir: string,
  lang: string
): Promise<string> {
  if (localeCache.has(lang)) return localeCache.get(lang);

  const url = `https://raw.githubusercontent.com/citation-style-language/locales/master/locales-${lang}.xml`;
  const cachePath = normalizePath(`${CACHE_DIR}/locales-${lang}.xml`);

  await ensureVaultDir(CACHE_DIR);

  if (await vaultAdapter().exists(cachePath)) {
    const data = await vaultAdapter().read(cachePath);
    localeCache.set(lang, data);
    return data;
  }

  const resp = await requestUrl({ url, throw: false });
  if (resp.status !== 200) {
    throw new Error(`Error downloading CSL locale ${lang}: HTTP ${resp.status}`);
  }
  const str = resp.text;
  if (str.startsWith('404')) {
    throw new Error(`Error downloading CSL locale: 404 Not Found for ${lang}`);
  }

  await vaultAdapter().write(cachePath, str);
  localeCache.set(lang, str);
  return str;
}

export async function getCSLStyle(
  styleCache: Map<string, string>,
  _cacheDir: string,
  url: string,
  explicitPath?: string
): Promise<string> {
  const key = explicitPath ?? url;

  if (styleCache.has(key)) return styleCache.get(key);

  if (explicitPath) {
    const raw = await readFileText(explicitPath);
    styleCache.set(key, raw);
    return raw;
  }

  // Normalize bare ids (e.g. "chicago-author-date") to full Zotero repository
  // URLs. Older data.json files stored only the id; passing the raw id to
  // requestUrl() throws "TypeError: Invalid URL" on Obsidian 1.13+.
  const ZOTERO_STYLE_BASE = 'https://www.zotero.org/styles/';
  const fullUrl = url.startsWith('http') ? url : `${ZOTERO_STYLE_BASE}${url}`;

  const filename = pathBasename(fullUrl);
  const cachePath = normalizePath(`${CACHE_DIR}/${filename}`);

  await ensureVaultDir(CACHE_DIR);

  if (await vaultAdapter().exists(cachePath)) {
    const data = await vaultAdapter().read(cachePath);
    // Reject stale error responses — valid CSL starts with '<'.
    if (data.trimStart().startsWith('<')) {
      styleCache.set(key, data);
      return data;
    }
    await vaultAdapter().remove(cachePath);
  }

  const resp = await requestUrl({ url: fullUrl, throw: false });
  if (resp.status !== 200) {
    throw new Error(`Error downloading CSL style: HTTP ${resp.status} from ${fullUrl}`);
  }
  const str = resp.text;
  await vaultAdapter().write(cachePath, str);
  styleCache.set(key, str);
  return str;
}

// ─── Zotero (Better BibTeX) ──────────────────────────────────────────────────

export const defaultHeaders = {
  'Content-Type': 'application/json',
  'User-Agent': 'obsidian/zotero',
  Accept: 'application/json',
  // Zotero 10 drops any request carrying an `Origin` header (Obsidian's
  // requestUrl sends one) unless it also carries this header — see
  // https://www.zotero.org/support/dev/zotero_10_for_developers. Without it
  // the local HTTP server closes the connection with no response.
  'Zotero-Allowed-Request': '1',
};

export async function isZoteroRunning(
  port: string = DEFAULT_ZOTERO_PORT
): Promise<boolean> {
  try {
    const result = await Promise.race<{ status: number; text: string } | null>([
      requestUrl({
        url: `http://127.0.0.1:${port}/better-bibtex/cayw?probe=true`,
        headers: { 'Zotero-Allowed-Request': '1' },
        throw: false,
      }),
      new Promise<null>((resolve) => window.setTimeout(() => resolve(null), 150)),
    ]);
    return result?.text === 'ready';
  } catch {
    return false;
  }
}

/** A Better BibTeX JSON-RPC response. The payload depends on the method, so
 *  the caller names it; `result` is absent when BBT reports an error. */
async function bbtPost<T = unknown>(
  port: string,
  body: object
): Promise<{ result?: T; error?: { message?: string } }> {
  const resp = await requestUrl({
    url: `http://127.0.0.1:${port}/better-bibtex/json-rpc`,
    method: 'POST',
    headers: defaultHeaders,
    body: JSON.stringify(body),
    throw: false,
  });
  if (resp.status !== 200) {
    throw new Error(`Zotero BBT: HTTP ${resp.status}`);
  }
  return resp.json as { result?: T; error?: { message?: string } };
}

export async function getZUserGroups(
  port: string = DEFAULT_ZOTERO_PORT
): Promise<Array<{ id: number; name: string }> | null> {
  if (!(await isZoteroRunning(port))) return null;
  const data = await bbtPost<Array<{ id: number; name: string }>>(port, {
    jsonrpc: '2.0',
    method: 'user.groups',
  });
  return data.result ?? null;
}

function panNum(n: number) {
  return n < 10 ? `0${n}` : String(n);
}

function timestampToZDate(ts: number) {
  const d = new Date(ts);
  return `${d.getUTCFullYear()}-${panNum(d.getUTCMonth() + 1)}-${panNum(d.getUTCDate())} ${panNum(d.getUTCHours())}:${panNum(d.getUTCMinutes())}:${panNum(d.getUTCSeconds())}`;
}

export async function getZModified(
  port: string = DEFAULT_ZOTERO_PORT,
  groupId: number,
  since: number
): Promise<CSLList | null> {
  if (!(await isZoteroRunning(port))) return null;
  const data = await bbtPost<CSLList>(port, {
    jsonrpc: '2.0',
    method: 'item.search',
    params: [[['dateModified', 'isAfter', timestampToZDate(since)]], groupId],
  });
  return data.result ?? null;
}

function applyGroupID(list: CSLList, groupId: number): CSLList {
  return list.map((item) => ({ ...item, groupID: groupId }));
}

export async function getZBib(
  port: string = DEFAULT_ZOTERO_PORT,
  _cacheDir: string,
  groupId: number,
  loadCached?: boolean
): Promise<CSLList | null> {
  const isRunning = await isZoteroRunning(port);
  const cachePath = normalizePath(`${CACHE_DIR}/zotero-library-${groupId}.json`);

  await ensureVaultDir(CACHE_DIR);

  if (loadCached || !isRunning) {
    if (await vaultAdapter().exists(cachePath)) {
      return applyGroupID(
        JSON.parse(await vaultAdapter().read(cachePath)) as CSLList,
        groupId
      );
    }
    if (!isRunning) return null;
  }

  const resp = await requestUrl({
    url: `http://127.0.0.1:${port}/better-bibtex/export/library?/${groupId}/library.json`,
    headers: { 'Zotero-Allowed-Request': '1' },
    throw: false,
  });
  if (resp.status !== 200) throw new Error(`Zotero BBT export: HTTP ${resp.status}`);

  const str = resp.text;
  await vaultAdapter().write(cachePath, str);
  return applyGroupID(JSON.parse(str) as CSLList, groupId);
}

export async function refreshZBib(
  port: string = DEFAULT_ZOTERO_PORT,
  _cacheDir: string,
  groupId: number,
  since: number
): Promise<{ list: CSLList; modified: Map<string, PartialCSLEntry> } | null> {
  if (!(await isZoteroRunning(port))) return null;

  const cachePath = normalizePath(`${CACHE_DIR}/zotero-library-${groupId}.json`);
  if (!(await vaultAdapter().exists(cachePath))) return null;

  const mList = (await getZModified(port, groupId, since)) as BbtCslEntry[] | null;
  if (!mList?.length) return null;

  const modified = new Map<string, PartialCSLEntry>();
  const newKeys = new Set<string>();

  for (const mod of mList) {
    mod.id = mod.citekey || mod['citation-key'];
    if (!mod.id) continue;
    // BBT's item.search response includes `key` (the stable 8-char Zotero
    // item key). Promote it to _zoteroKey so stale-citekey detection works.
    if (!mod._zoteroKey && mod.key) mod._zoteroKey = mod.key;
    modified.set(mod.id, mod);
    newKeys.add(mod.id);
  }

  // Build zoteroKey → new citekey for entries that carry a stable item key.
  const zoteroKeyToNewId = new Map<string, string>();
  for (const [id, entry] of modified.entries()) {
    if (entry._zoteroKey) zoteroKeyToNewId.set(entry._zoteroKey, id);
  }

  const rawList = JSON.parse(await vaultAdapter().read(cachePath)) as CSLList;

  // Drop stale entries: same Zotero item (_zoteroKey) but old citekey.
  const list = rawList.filter((item) => {
    if (!item._zoteroKey) return true; // no stable key — keep it
    const newId = zoteroKeyToNewId.get(item._zoteroKey);
    return !newId || newId === item.id;
  });

  for (let i = 0; i < list.length; i++) {
    if (modified.has(list[i].id)) {
      newKeys.delete(list[i].id);
      list[i] = modified.get(list[i].id)!;
    }
  }
  for (const key of newKeys) list.push(modified.get(key));

  await vaultAdapter().write(cachePath, JSON.stringify(list));
  return { list: applyGroupID(list, groupId), modified };
}

// ─── Zotero native REST API (Zotero 7/8, no Better BibTeX) ──────────────────

/** A page from Zotero's native local API. `data` is the JSON body, whose
 *  shape depends on the endpoint (items, collections, …), so callers name it. */
/**
 * Upper bound for one Zotero local-API request. Without it, `requestUrl` can
 * hang indefinitely when Zotero accepts the connection but never answers (for
 * example, the "Allow other applications…" setting is off), which used to stall
 * a note render waiting for a priority fetch. Overshooting is harmless: the
 * background refresh retries later.
 */
const ZOTERO_REQUEST_TIMEOUT_MS = 8_000;

/** Reject a promise that settles later than `ms`, so a stuck request can't hang us. */
function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = window.setTimeout(
      () => reject(new Error(`${label} timed out after ${ms}ms`)),
      ms
    );
    promise.then(
      (value) => {
        window.clearTimeout(timer);
        resolve(value);
      },
      (error) => {
        window.clearTimeout(timer);
        reject(error);
      }
    );
  });
}

async function zoteroNativeGet<T = unknown>(
  port: string,
  apiPath: string
): Promise<{ data: T; version: number; totalResults?: number }> {
  const resp = await withTimeout(
    requestUrl({
      url: `http://127.0.0.1:${port}${apiPath}`,
      method: 'GET',
      headers: defaultHeaders,
      throw: false,
    }),
    ZOTERO_REQUEST_TIMEOUT_MS,
    'Zotero native request'
  );
  if (resp.status !== 200) throw new Error(`Zotero native: HTTP ${resp.status} for ${apiPath}`);
  const headers = resp.headers ?? {};
  const version = Number(
    headers['last-modified-version'] ?? headers['Last-Modified-Version'] ?? 0
  );
  const totalRaw = headers['total-results'] ?? headers['Total-Results'];
  const totalResults = totalRaw != null ? Number(totalRaw) : undefined;
  return { data: resp.json as T, version, totalResults };
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => window.setTimeout(resolve, ms));
}

/** Fetch one page, retrying transient failures with exponential backoff. */
async function fetchNativePageWithRetry<T = unknown>(
  port: string,
  apiPath: string,
  attempts = 4
): Promise<{ data: T; version: number; totalResults?: number }> {
  let lastErr: unknown;
  for (let i = 0; i < attempts; i++) {
    try {
      return await zoteroNativeGet<T>(port, apiPath);
    } catch (e) {
      lastErr = e;
      await sleep(500 * 2 ** i); // 0.5s, 1s, 2s …
    }
  }
  throw lastErr;
}

async function fetchAllZoteroItemsNative(
  port: string,
  libraryType: 'users' | 'groups',
  libraryId: number | string,
  since?: number
): Promise<{ items: ZoteroItem[]; version: number }> {
  const limit = 100;
  let start = 0;
  const allItems: ZoteroItem[] = [];
  let libraryVersion = 0;
  const sinceParam = since !== undefined ? `&since=${since}` : '';
  let hasMore = true;
  let expectedTotal: number | undefined;

  while (hasMore) {
    const { data, version, totalResults } = await fetchNativePageWithRetry<ZoteroItem[]>(
      port,
      `/api/${libraryType}/${libraryId}/items?format=json&itemType=-attachment&limit=${limit}&start=${start}${sinceParam}`
    );
    libraryVersion = version;
    if (expectedTotal === undefined && totalResults != null) {
      expectedTotal = totalResults;
    }
    if (!Array.isArray(data) || data.length === 0) {
      hasMore = false;
      continue;
    }
    allItems.push(...data);
    if (data.length < limit) {
      hasMore = false;
    }
    start += limit;
  }

  // Guard against a silently-truncated fetch: a partial library would build a
  // partial index that is treated as complete until the next restart. Throwing
  // here means getZBibNative() never writes a partial cache, and loadGlobalZBib
  // schedules a retry instead of accepting the short result.
  if (expectedTotal != null && allItems.length < expectedTotal) {
    throw new Error(
      `Zotero native: incomplete library fetch (${allItems.length}/${expectedTotal} items)`
    );
  }

  return { items: allItems, version: libraryVersion };
}

import {
  zoteroItemToCSL as _zoteroItemToCSL,
  type ZoteroItem,
  type ZoteroTag,
} from './zotero-csl';

function nativeLibraryCoords(groupId: number): {
  libraryType: 'users' | 'groups';
  libraryId: number | string;
} {
  return groupId === 1
    ? { libraryType: 'users', libraryId: 0 }
    : { libraryType: 'groups', libraryId: groupId };
}

export async function isZoteroRunningNative(
  port: string = DEFAULT_ZOTERO_PORT
): Promise<boolean> {
  try {
    const result = await Promise.race<{ data: unknown; version: number } | null>([
      zoteroNativeGet(port, '/api/users/0/items?limit=1'),
      new Promise<null>((resolve) => window.setTimeout(() => resolve(null), 2000)),
    ]);
    return result !== null && Array.isArray(result.data);
  } catch {
    return false;
  }
}

/** A Zotero collection as the local API returns it (only what we need). */
/**
 * The parsed bibliography cache file (`bib-cache.json`). Read defensively, so
 * every field is optional.
 */
interface BibCacheFile {
  items?: PartialCSLEntry[];
  version?: number;
  builtAt?: number;
  itemCount?: number;
  /** The CSL mapping version the cache was built with (see `needsMappingRemap`). */
  mappingVersion?: number;
}

export interface ZoteroCollectionRaw {
  key: string;
  name: string;
  /** Parent collection key, or false/null for a top-level collection. */
  parentCollection?: string | false | null;
}

/**
 * Fetch every collection of a library (paginated), for the collection-name
 * index the import dialogue builds paths from. Native API only; returns null
 * when Zotero is unreachable (the caller keeps its previous index).
 */
export async function fetchCollectionsNative(
  port: string = DEFAULT_ZOTERO_PORT,
  groupId: number = 1
): Promise<ZoteroCollectionRaw[] | null> {
  if (!(await isZoteroRunningNative(port))) return null;
  const { libraryType, libraryId } = nativeLibraryCoords(groupId);
  const limit = 100;
  const out: ZoteroCollectionRaw[] = [];
  for (let start = 0; ; start += limit) {
    const { data } = await fetchNativePageWithRetry<ZoteroItem[]>(
      port,
      `/api/${libraryType}/${libraryId}/collections?format=json&limit=${limit}&start=${start}`
    );
    if (!Array.isArray(data) || data.length === 0) break;
    for (const c of data) {
      const key = typeof c?.key === 'string' ? c.key : '';
      const name = typeof c?.data?.name === 'string' ? c.data.name : '';
      if (!key) continue;
      out.push({
        key,
        name,
        parentCollection: c?.data?.parentCollection ?? null,
      });
    }
    if (data.length < limit) break;
  }
  return out;
}

export async function getZUserGroupsNative(
  port: string = DEFAULT_ZOTERO_PORT
): Promise<Array<{ id: number; name: string }> | null> {
  if (!(await isZoteroRunningNative(port))) return null;

  const groups: Array<{ id: number; name: string }> = [
    { id: 1, name: 'My Library' },
  ];

  try {
    const { data } = await zoteroNativeGet<
      Array<{ id: number; data?: { name?: string } }>
    >(port, '/api/users/0/groups');
    if (Array.isArray(data)) {
      for (const g of data) {
        groups.push({ id: g.id, name: g.data?.name ?? `Group ${g.id}` });
      }
    }
  } catch (e) {
    console.error('scholar-weft: error fetching Zotero groups:', e);
  }

  return groups;
}

export async function getZBibNative(
  port: string = DEFAULT_ZOTERO_PORT,
  _cacheDir: string,
  groupId: number,
  loadCached?: boolean
): Promise<{ list: CSLList | null; version: number }> {
  const isRunning = await isZoteroRunningNative(port);
  const cachePath = normalizePath(`${CACHE_DIR}/zotero-native-library-${groupId}.json`);

  await ensureVaultDir(CACHE_DIR);

  if (loadCached || !isRunning) {
    if (await vaultAdapter().exists(cachePath)) {
      const cacheData = JSON.parse(
      await vaultAdapter().read(cachePath)
    ) as BibCacheFile;
      // Serve the cached library whenever the caller asked for the cache, even
      // if a CSL-mapping re-map is pending. Withholding it left citations
      // unformatted until Zotero was reachable, even though the cache was good
      // enough to render; the background refresh re-maps and re-renders. When
      // the caller did NOT ask for the cache, only fall back to it if Zotero is
      // unreachable (a live load is otherwise the point).
      if (loadCached || !needsMappingRemap(cacheData) || !isRunning) {
        return {
          list: applyGroupID(cacheData.items, groupId),
          version: cacheData.version ?? 0,
        };
      }
    } else if (!isRunning) {
      return { list: null, version: 0 };
    }
  }

  const { libraryType, libraryId } = nativeLibraryCoords(groupId);
  const { items: rawItems, version } = await fetchAllZoteroItemsNative(
    port,
    libraryType,
    libraryId
  );

  const cslItems: PartialCSLEntry[] = [];
  for (const rawItem of rawItems) {
    const cslItem = _zoteroItemToCSL(rawItem, groupId);
    if (cslItem) cslItems.push(cslItem);
  }

  const itemCount = await fetchLibraryCountNative(port, groupId);
  await vaultAdapter().write(
    cachePath,
    JSON.stringify({
      items: cslItems,
      version,
      builtAt: Date.now(),
      itemCount,
      mappingVersion: MAPPING_VERSION,
    })
  );

  return { list: applyGroupID(cslItems, groupId), version };
}

/**
 * The library's current top-level item count (`Total-Results` for `/items`).
 * One cheap request that notices a DELETION: a delta can never report one, but a
 * shrinking total can. Returns null when Zotero is unreachable.
 */
export async function fetchLibraryCountNative(
  port: string = DEFAULT_ZOTERO_PORT,
  libraryID: number = 1
): Promise<number | null> {
  if (!(await isZoteroRunningNative(port))) return null;
  const { libraryType, libraryId } = nativeLibraryCoords(libraryID);
  try {
    const { totalResults } = await zoteroNativeGet(
      port,
      `/api/${libraryType}/${libraryId}/items?itemType=-attachment&limit=1&format=json`
    );
    return typeof totalResults === 'number' ? totalResults : null;
  } catch {
    return null;
  }
}

/**
 * Keys of items currently in the Zotero TRASH, for one library.
 *
 * `/items` EXCLUDES trashed items, so a trashed item is never in a refresh
 * delta and would linger in our cache forever. The local API has no `/deleted`
 * endpoint, so `/items/trash` is the only way to learn about them. Best-effort:
 * an empty set on any failure.
 */
export async function fetchTrashedItemKeysNative(
  port: string = DEFAULT_ZOTERO_PORT,
  libraryID: number = 1
): Promise<Set<string>> {
  const out = new Set<string>();
  if (!(await isZoteroRunningNative(port))) return out;
  const { libraryType, libraryId } = nativeLibraryCoords(libraryID);
  const limit = 100;
  let start = 0;
  try {
    for (;;) {
      const { data } = await zoteroNativeGet(
        port,
        `/api/${libraryType}/${libraryId}/items/trash?format=json&limit=${limit}&start=${start}`
      );
      if (!Array.isArray(data) || data.length === 0) break;
      for (const raw of data) {
        const it = raw as ZoteroItem;
        const key = String(it?.key ?? it?.data?.key ?? '');
        if (key) out.add(key);
      }
      if (data.length < limit) break;
      start += limit;
    }
  } catch {
    // best effort — keep whatever was collected
  }
  return out;
}

/** How long a persisted library cache may go before a full resync — the only
 *  way a PERMANENTLY deleted item (in neither `/items` nor `/items/trash`) is
 *  ever dropped. */
const LIBRARY_RESYNC_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * Bump whenever `zoteroItemToCSL` changes how a Zotero item maps to CSL fields
 * (a new field, a renamed variable, a title fallback). The persisted library
 * cache is otherwise only DELTA-refreshed, so an item UNCHANGED in Zotero is
 * never re-mapped and keeps the old fields — that is why a legal case stayed
 * title-less after the `caseName`→`title` fix. A version mismatch forces one
 * FULL refetch, the same one-time-migration pattern as the `_version` /
 * `_creators` backfill.
 */
export const MAPPING_VERSION = 3;

/** Does a persisted library cache predate the current CSL mapping? */
export function needsMappingRemap(
  cacheData: { mappingVersion?: number } | null | undefined
): boolean {
  return (cacheData?.mappingVersion ?? 0) !== MAPPING_VERSION;
}

/** The library's current `Last-Modified-Version`, or 0. */
export async function fetchLibraryVersionNative(
  port: string = DEFAULT_ZOTERO_PORT,
  libraryID: number = 1
): Promise<number> {
  if (!(await isZoteroRunningNative(port))) return 0;
  const { libraryType, libraryId } = nativeLibraryCoords(libraryID);
  try {
    const { version } = await zoteroNativeGet(
      port,
      `/api/${libraryType}/${libraryId}/items?limit=1&format=json`
    );
    return version || 0;
  } catch {
    return 0;
  }
}

async function fetchItemsSinceNative(
  port: string,
  libraryID: number,
  itemType: string,
  since: number
): Promise<{ items: ZoteroItem[]; version: number }> {
  const { libraryType, libraryId } = nativeLibraryCoords(libraryID);
  const limit = 100;
  let start = 0;
  const out: ZoteroItem[] = [];
  let version = 0;
  for (;;) {
    const { data, version: v } = await zoteroNativeGet<ZoteroItem[]>(
      port,
      `/api/${libraryType}/${libraryId}/items?itemType=${itemType}&since=${since}&format=json&limit=${limit}&start=${start}`
    );
    if (v) version = v;
    if (!Array.isArray(data) || data.length === 0) break;
    out.push(...data);
    if (data.length < limit) break;
    start += limit;
  }
  return { items: out, version };
}

/**
 * Items changed since `since`, split into attachments and annotations, each with
 * its parent key (attachment → top-level item; annotation → its attachment).
 * This is what catches ANNOTATION edits, which never bump the parent item's
 * version and so never appear in the metadata delta.
 */
export async function fetchChildDeltaNative(
  port: string,
  libraryID: number,
  since: number
): Promise<{
  attachments: Array<{
    key: string;
    parentItem: string;
    dateModified: string;
    lastRead: number | null;
  }>;
  annotations: Array<{
    key: string;
    parentItem: string;
    dateModified: string;
    lastRead: number | null;
  }>;
  version: number;
} | null> {
  if (!(await isZoteroRunningNative(port))) return null;
  try {
    const att = await fetchItemsSinceNative(port, libraryID, 'attachment', since);
    const ann = await fetchItemsSinceNative(port, libraryID, 'annotation', since);
    const toItem = (
      it: ZoteroItem
    ): {
      key: string;
      parentItem: string;
      dateModified: string;
      lastRead: number | null;
    } | null => {
      const key = String(it?.key ?? it?.data?.key ?? '');
      const parentItem = String(it?.data?.parentItem ?? '');
      const dateModified = String(it?.data?.dateModified ?? '');
      const lastRead =
        typeof it?.data?.lastRead === 'number' ? it.data.lastRead : null;
      return key ? { key, parentItem, dateModified, lastRead } : null;
    };
    return {
      attachments: att.items
        .map(toItem)
        .filter(
          (x): x is {
            key: string;
            parentItem: string;
            dateModified: string;
            lastRead: number | null;
          } => !!x
        ),
      annotations: ann.items
        .map(toItem)
        .filter(
          (x): x is {
            key: string;
            parentItem: string;
            dateModified: string;
            lastRead: number | null;
          } => !!x
        ),
      version: Math.max(att.version, ann.version),
    };
  } catch {
    return null;
  }
}

/** The top-level item key an attachment belongs to, or null (point lookup). */
export async function fetchItemParentNative(
  port: string,
  libraryID: number,
  itemKey: string
): Promise<string | null> {
  if (!itemKey || !(await isZoteroRunningNative(port))) return null;
  const { libraryType, libraryId } = nativeLibraryCoords(libraryID);
  try {
    const { data } = await zoteroNativeGet<ZoteroItem>(
      port,
      `/api/${libraryType}/${libraryId}/items/${itemKey}?format=json`
    );
    const parent = data?.data?.parentItem;
    return typeof parent === 'string' && parent ? parent : null;
  } catch {
    return null;
  }
}

/** CSL creator-list keys, used to detect a cache that predates `_creators`. */
const CSL_CREATOR_KEYS = [
  'author',
  'editor',
  'translator',
  'contributor',
  'container-author',
  'collection-editor',
  'director',
  'interviewer',
  'composer',
  'producer',
  'script-writer',
  'reviewed-author',
  'performer',
  'lyricist',
  'recipient',
  'witness',
  'illustrator',
  'editorial-director',
];

export async function refreshZBibNative(
  port: string = DEFAULT_ZOTERO_PORT,
  _cacheDir: string,
  groupId: number,
  sinceVersion: number
): Promise<{
  list: CSLList;
  modified: Map<string, PartialCSLEntry>;
  /** True when this was a FULL rebuild (replace the caller's list, don't merge). */
  full: boolean;
  /** Old citekey → new citekey, for remapping the search recents. */
  renamed: Map<string, string>;
  /** The library's new Last-Modified-Version, so the caller can advance its
   *  watermark (otherwise the SAME delta is re-fetched on every refresh). */
  version: number;
} | null> {
  if (!(await isZoteroRunningNative(port))) return null;

  const cachePath = normalizePath(`${CACHE_DIR}/zotero-native-library-${groupId}.json`);
  if (!(await vaultAdapter().exists(cachePath))) return null;

  // One-time migration: caches written before per-item `_version` tracking
  // have no versions on most entries, so per-key render-cache invalidation
  // can't work. The same pass backfills `_creators` (ordered creators with
  // Zotero's own creatorType), which older caches lack. Force a full re-fetch
  // (since=0) so every entry gets both written back; skipped once migrated.
  const cacheData = JSON.parse(
      await vaultAdapter().read(cachePath)
    ) as BibCacheFile;

  // Force a full re-fetch when the CSL MAPPING changed — the delta would never
  // re-map an item unchanged in Zotero.
  if (needsMappingRemap(cacheData)) sinceVersion = 0;

  const list0 = cacheData.items as StoredCSLEntry[];
  let versionedCount = 0;
  let creatorsMissing = false;
  for (const it of list0) {
    if (it._version != null) versionedCount++;
    const hasCreators =
      !Array.isArray(it._creators) &&
      CSL_CREATOR_KEYS.some((k) => Array.isArray(it[k]) && (it[k] as unknown[]).length);
    if (hasCreators) creatorsMissing = true;
  }
  if (list0.length && (versionedCount < list0.length || creatorsMissing)) {
    sinceVersion = 0;
  }

  // Also force a FULL re-fetch when the library COUNT shrank (one cheap
  // request — a delta can never report a deletion), or when the cache is older
  // than LIBRARY_RESYNC_MS (covers corruption / silent drift). Only a full
  // rebuild drops a permanently deleted item.
  const cacheBuiltAt = typeof cacheData.builtAt === 'number' ? cacheData.builtAt : 0;
  const cachedCount =
    typeof cacheData.itemCount === 'number' ? cacheData.itemCount : null;
  const currentCount = await fetchLibraryCountNative(port, groupId);
  const shrank =
    currentCount != null && cachedCount != null && currentCount < cachedCount;
  const stale =
    Boolean(list0.length) && Date.now() - cacheBuiltAt > LIBRARY_RESYNC_MS;
  if (shrank || stale) sinceVersion = 0;
  const fullFetch = sinceVersion === 0;

  const { libraryType, libraryId } = nativeLibraryCoords(groupId);
  const { items: rawItems, version } = await fetchAllZoteroItemsNative(
    port,
    libraryType,
    libraryId,
    sinceVersion
  );

  const modified = new Map<string, PartialCSLEntry>();
  const newKeys = new Set<string>();

  for (const rawItem of rawItems ?? []) {
    const cslItem = _zoteroItemToCSL(rawItem, groupId);
    if (!cslItem?.id) continue;
    modified.set(cslItem.id, cslItem);
    newKeys.add(cslItem.id);
  }

  // Build zoteroKey → new citekey. _zoteroKey is always set by zoteroItemToCSL.
  const zoteroKeyToNewId = new Map<string, string>();
  for (const [id, entry] of modified.entries()) {
    if (entry._zoteroKey) zoteroKeyToNewId.set(entry._zoteroKey, id);
  }

  const rawList = cacheData.items;

  // Old cache citekey → new citekey, matched by the STABLE Zotero key (`_zoteroKey`).
  // A rename must be REMAPPED in the search recents, not merely dropped.
  const renamed = new Map<string, string>();
  for (const old of rawList) {
    const zk = (old as { _zoteroKey?: unknown })._zoteroKey;
    if (typeof zk !== 'string') continue;
    const newId = zoteroKeyToNewId.get(zk);
    if (newId && newId !== old.id) renamed.set(old.id, newId);
  }

  // On a FULL fetch the list is rebuilt from scratch, so entries the library no
  // longer has (permanently deleted) are dropped. Otherwise merge the delta,
  // dropping only stale-citekey duplicates.
  const list = fullFetch
    ? ([] as CSLList)
    : rawList.filter((item) => {
        if (!item._zoteroKey) return true; // legacy entries without key — keep
        const newId = zoteroKeyToNewId.get(item._zoteroKey);
        return !newId || newId === item.id;
      });

  for (let i = 0; i < list.length; i++) {
    if (modified.has(list[i].id)) {
      newKeys.delete(list[i].id);
      list[i] = modified.get(list[i].id)!;
    }
  }
  for (const key of newKeys) list.push(modified.get(key));

  // Drop items now in the Zotero TRASH. This MUST run even when the delta is
  // EMPTY: `/items` never returns trashed items, so a trashed item can never
  // appear in `rawItems`. The early `return null` that used to sit above this
  // is exactly why a trashed item lingered in the persisted file forever.
  const trashed = await fetchTrashedItemKeysNative(port, groupId);
  let pruned = 0;
  if (trashed.size) {
    const kept = list.filter((item) => {
      const gone =
        typeof item._zoteroKey === 'string' && trashed.has(item._zoteroKey);
      if (gone) pruned++;
      return !gone;
    });
    if (pruned) {
      list.length = 0;
      list.push(...kept);
    }
    for (const [k, v] of [...modified.entries()]) {
      const zk = v._zoteroKey;
      if (typeof zk === 'string' && trashed.has(zk)) modified.delete(k);
    }
  }

  // Nothing changed at all → let the caller keep the existing cache.
  if (!rawItems?.length && pruned === 0) return null;

  await vaultAdapter().write(
    cachePath,
    JSON.stringify({
      items: list,
      version,
      builtAt: Date.now(),
      itemCount: currentCount ?? cachedCount ?? undefined,
      mappingVersion: MAPPING_VERSION,
    })
  );

  return {
    list: applyGroupID(list, groupId),
    modified,
    full: fullFetch,
    renamed,
    version,
  };
}

/** What the per-citekey lookup returns: the key, a deep link, and its PDFs. */
export interface NativeItemJSON {
  citekey: string;
  citationKey: string;
  /** A `zotero://select/…` deep link for the item. */
  select: string;
  attachments: Array<{ path: string }>;
}

export async function getItemJSONFromCiteKeysNative(
  port: string = DEFAULT_ZOTERO_PORT,
  citeKeys: string[],
  libraryID: number
): Promise<NativeItemJSON[] | null> {
  if (!(await isZoteroRunningNative(port))) return null;

  const { libraryType, libraryId } = nativeLibraryCoords(libraryID);
  const results: NativeItemJSON[] = [];

  // Parallelize per-key fetches (concurrency ~6) — sequential HTTP to the
  // local Zotero API for 30+ keys is what made cold renders take minutes.
  const CONCURRENCY = 6;
  const queue = [...citeKeys];
  const workers = Array.from({ length: Math.min(CONCURRENCY, queue.length) }, async () => {
    while (queue.length) {
      const citeKey = queue.shift();
      try {
        const { data } = await zoteroNativeGet<ZoteroItem[]>(
          port,
          `/api/${libraryType}/${libraryId}/items?format=json&q=${encodeURIComponent(citeKey)}&limit=10`
        );
        if (!Array.isArray(data)) continue;

        const match = data.find((item) => item.data?.citationKey === citeKey);
        if (!match) continue;

        const itemKey = match.key;
        const selectUrl =
          libraryID === 1
            ? `zotero://select/library/items/${itemKey}`
            : `zotero://select/groups/${libraryID}/items/${itemKey}`;

        const { data: children } = await zoteroNativeGet<ZoteroItem[]>(
          port,
          `/api/${libraryType}/${libraryId}/items/${itemKey}/children?format=json&itemType=attachment`
        );

        // PDF file path: the LOCAL Zotero API (localhost:23119) exposes it in
        // `links.enclosure.href` (file:///...), NOT in `data.path` (which is
        // absent here — it only exists via the JSON-RPC/BBT endpoint). The
        // original Pandoc Reference List used the BBT endpoint, which is why
        // PDF links "used to work". Support both shapes.
        const attachments = Array.isArray(children)
          ? children
              .filter((c) => {
                if (c.data?.contentType !== 'application/pdf') return false;
                const href = c.links?.enclosure?.href;
                return href || c.data?.path;
              })
              .map((c) => {
                const href = c.links?.enclosure?.href;
                const path = c.data?.path;
                // Normalize file:///... → plain filesystem path; strip query.
                const raw = href ?? path;
                const clean =
                  typeof raw === 'string'
                    ? raw.replace(/^file:\/\//, '').split('?')[0]
                    : '';
                return { path: clean ? decodeURIComponent(clean) : '' };
              })
          : [];

        results.push({ citekey: citeKey, citationKey: citeKey, select: selectUrl, attachments });
      } catch {
        // skip individual failures
      }
    }
  });
  await Promise.all(workers);

  return results.length ? results : null;
}

/** The item's children, bucketed the way the note-context mappers want them. */
export interface RawZoteroChildren {
  attachments: ZoteroItem[];
  annotations: ZoteroItem[];
  notes: ZoteroItem[];
}

/**
 * Fetch every child of an item — attachments, child notes, and the
 * annotations that hang off those attachments — for the note-import path.
 *
 * Two calls, because Zotero's `children` endpoint returns only DIRECT children
 * unless an `itemType` filter is given: the unfiltered call yields the item's
 * notes and attachments, while `itemType=annotation` resolves annotations at
 * any depth (its response carries each annotation's `parentItem`, so they
 * re-attach to the right attachment). The local server also lists an
 * annotation under its attachment when queried directly, so duplicates are
 * de-duplicated by key.
 *
 * Returns `null` when Zotero isn't running, so the caller can degrade instead
 * of throwing.
 */
export async function fetchItemChildrenNative(
  port: string = DEFAULT_ZOTERO_PORT,
  itemKey: string,
  libraryID: number
): Promise<RawZoteroChildren | null> {
  if (!itemKey) return { attachments: [], annotations: [], notes: [] };
  if (!(await isZoteroRunningNative(port))) return null;

  const { libraryType, libraryId } = nativeLibraryCoords(libraryID);
  const base = `/api/${libraryType}/${libraryId}/items/${itemKey}/children`;
  const safeGet = async (
    path: string
  ): Promise<{ data: ZoteroItem[] } | null> => {
    try {
      return await zoteroNativeGet<ZoteroItem[]>(port, path);
    } catch {
      return null;
    }
  };
  const [direct, annotationOnly] = await Promise.all([
    safeGet(`${base}?format=json`),
    safeGet(`${base}?itemType=annotation&format=json`),
  ]);

  const attachments: ZoteroItem[] = [];
  const annotations: ZoteroItem[] = [];
  const notes: ZoteroItem[] = [];
  const seen = new Set<string>();

  for (const item of [
    ...(Array.isArray(direct?.data) ? direct.data : []),
    ...(Array.isArray(annotationOnly?.data) ? annotationOnly.data : []),
  ]) {
    const type = item?.data?.itemType;
    if (type === 'attachment') {
      attachments.push(item);
    } else if (type === 'annotation') {
      const key = String(item?.key ?? item?.data?.key ?? '');
      if (key && !seen.has(key)) {
        seen.add(key);
        annotations.push(item);
      }
    } else if (type === 'note') {
      notes.push(item);
    }
  }

  return { attachments, annotations, notes };
}

/**
 * Fetch an item's Zotero TAGS live.
 *
 * Tags live in the cached CSL entry too (`_tags`), but that cache is only
 * refreshed at startup or when the `@@` popup opens — so a tag added in Zotero
 * mid-session would be missing from an import. Everything else the import reads
 * (annotations, related items) is fetched live, so tags are too, and all three
 * agree on what Zotero currently holds.
 *
 * Returns `null` when the item could not be read (Zotero not running, item
 * missing), so the caller can fall back to the cached value rather than
 * importing a note with no tags at all.
 */
export async function fetchItemTagsNative(
  port: string = DEFAULT_ZOTERO_PORT,
  itemKey: string,
  libraryID: number
): Promise<string[] | null> {
  if (!itemKey) return null;
  if (!(await isZoteroRunningNative(port))) return null;
  const { libraryType, libraryId } = nativeLibraryCoords(libraryID);
  try {
    const { data } = await zoteroNativeGet<ZoteroItem>(
      port,
      `/api/${libraryType}/${libraryId}/items/${itemKey}?format=json`
    );
    const tags = data?.data?.tags;
    if (!Array.isArray(tags)) return null;
    return tags
      .map((t: ZoteroTag) => t?.tag)
      .filter((t: unknown): t is string => typeof t === 'string' && !!t);
  } catch {
    return null;
  }
}

/**
 * A literature note's item, with the raw data needed to resolve its Zotero
 * *related items* (which are item keys, not citekeys).
 */
export async function fetchItemRelationsNative(
  port: string = DEFAULT_ZOTERO_PORT,
  itemKey: string,
  libraryID: number
): Promise<string[]> {
  if (!itemKey) return [];
  if (!(await isZoteroRunningNative(port))) return [];
  const { libraryType, libraryId } = nativeLibraryCoords(libraryID);
  try {
    const { data } = await zoteroNativeGet<ZoteroItem>(
      port,
      `/api/${libraryType}/${libraryId}/items/${itemKey}?format=json`
    );
    const relations = data?.data?.relations;
    if (!relations || typeof relations !== 'object') return [];
    const keys: string[] = [];
    for (const [predicate, targets] of Object.entries(relations)) {
      // `dc:relation` is Zotero's "Related" links; ignore other predicates.
      if (predicate !== 'dc:relation') continue;
      for (const target of Array.isArray(targets) ? targets : [targets]) {
        const key = String(target).replace(/^.*\//, '').trim();
        if (key) keys.push(key);
      }
    }
    return keys;
  } catch {
    return [];
  }
}

/**
 * Resolve item keys to citekeys in one request per key, using the native API.
 * Best-effort: an item without a citation key is skipped.
 */
export async function citekeysForItemKeys(
  port: string = DEFAULT_ZOTERO_PORT,
  itemKeys: string[],
  libraryID: number
): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  if (!itemKeys.length) return out;
  if (!(await isZoteroRunningNative(port))) return out;
  const { libraryType, libraryId } = nativeLibraryCoords(libraryID);
  const queue = [...new Set(itemKeys)];
  const workers = Array.from(
    { length: Math.min(6, queue.length) },
    async () => {
      while (queue.length) {
        const key = queue.shift();
        try {
          const { data } = await zoteroNativeGet<ZoteroItem>(
            port,
            `/api/${libraryType}/${libraryId}/items/${key}?format=json`
          );
          const citationKey = data?.data?.citationKey;
          if (typeof citationKey === 'string' && citationKey) {
            out.set(key, citationKey);
          }
        } catch {
          // skip individual failures
        }
      }
    }
  );
  await Promise.all(workers);
  return out;
}

/**
 * Fetch CSL entries for specific citekeys from the native Zotero API — used to
 * render a note's citations BEFORE the full library has finished loading.
 * Mirrors `getItemJSONFromCiteKeysNative` but returns the CSL entry itself.
 * Parallelised (~6), and best-effort: a key that isn't found is simply skipped.
 */
export async function getCSLEntriesForCiteKeysNative(
  port: string = DEFAULT_ZOTERO_PORT,
  citeKeys: string[],
  groupId: number
): Promise<PartialCSLEntry[]> {
  if (!(await isZoteroRunningNative(port))) return [];

  const { libraryType, libraryId } = nativeLibraryCoords(groupId);
  const out: PartialCSLEntry[] = [];
  const seen = new Set<string>();
  const queue = [...citeKeys];
  const CONCURRENCY = 6;

  const workers = Array.from(
    { length: Math.min(CONCURRENCY, queue.length) },
    async () => {
      while (queue.length) {
        const citeKey = queue.shift();
        if (seen.has(citeKey)) continue;
        seen.add(citeKey);
        try {
          const { data } = await zoteroNativeGet<ZoteroItem[]>(
            port,
            `/api/${libraryType}/${libraryId}/items?format=json&itemType=-attachment&limit=25&q=${encodeURIComponent(citeKey)}`
          );
          if (!Array.isArray(data)) continue;
          const match = data.find((it) => it.data?.citationKey === citeKey);
          if (!match) continue;
          const csl = _zoteroItemToCSL(match, groupId);
          if (csl) out.push(csl);
        } catch {
          // skip individual failures
        }
      }
    }
  );
  await Promise.all(workers);
  return out;
}

export async function getItemJSONFromCiteKeys(
  port: string = DEFAULT_ZOTERO_PORT,
  citeKeys: string[],
  libraryID: number
): Promise<PartialCSLEntry[] | null> {
  if (!(await isZoteroRunning(port))) return null;

  try {
    const data = await bbtPost<string>(port, {
      jsonrpc: '2.0',
      method: 'item.export',
      params: [citeKeys, '36a3b0b5-bad0-4a04-b79b-441c7cef77db', libraryID],
    });

    if (data.error?.message) {
      console.error(new Error(data.error.message));
      return null;
    }

    const parsed = Array.isArray(data.result)
      ? (JSON.parse(String(data.result[2])) as { items?: PartialCSLEntry[] })
      : (JSON.parse(String(data.result)) as { items?: PartialCSLEntry[] });
    return parsed.items ?? null;
  } catch (e) {
    console.error(e);
    return null;
  }
}

/**
 * Search Zotero (native API) for items matching `query`.
 *
 * Used for live autocomplete — like ZotLit, this queries Zotero in real-time
 * so suggestions work even when no groups have been pre-loaded into the fuse
 * index. When `groupIds` is empty, "My Library" (group 1) is searched.
 *
 * Throws if Zotero is unreachable — callers should catch.
 */
export async function searchZoteroNative(
  port: string = DEFAULT_ZOTERO_PORT,
  query: string,
  groupIds: number[] = [],
  limit = 20
): Promise<PartialCSLEntry[]> {
  const encoded = encodeURIComponent(query);
  const targets = groupIds.length ? groupIds : [1];
  const results: PartialCSLEntry[] = [];

  debugLog('[sw:zotero-search] searchZoteroNative called, port=', port, 'query=', query, 'targets=', targets);

  for (const groupId of targets) {
    const libraryType = groupId === 1 ? 'users' : 'groups';
    const libraryId = groupId === 1 ? 0 : groupId;
    const url = `/api/${libraryType}/${libraryId}/items?q=${encoded}&format=json&itemType=-attachment&limit=${limit}`;
    debugLog('[sw:zotero-search] GET', `http://127.0.0.1:${port}${url}`);
    try {
      const { data } = await zoteroNativeGet<ZoteroItem[]>(port, url);
      debugLog('[sw:zotero-search] response type=', typeof data, Array.isArray(data) ? `array[${data.length}]` : String(data)?.slice(0, 100));
      if (!Array.isArray(data)) continue;
      for (const item of data) {
        const cslItem = _zoteroItemToCSL(item, groupId);
        if (cslItem) results.push(cslItem);
      }
    } catch (e) {
      debugLog('[sw:zotero-search] request threw:', e);
      throw e;
    }
  }

  debugLog('[sw:zotero-search] returning', results.length, 'CSL items');
  return results;
}

/**
 * Search the library through Better BibTeX's JSON-RPC `item.search`. Unlike the
 * native `?q=` search — which returns child notes/attachments and can bury the
 * citeable item — this searches real item fields (`citationKey`, `title`,
 * `author`, …) and returns one rich entry per matching item, so it's reliable
 * for citekey autocomplete and works before the full library has loaded.
 *
 * `conditions` is a list of `[field, operator, value]` triples, ANDed together
 * (e.g. `[['citationKey', 'contains', 'smith']]`). Best-effort: returns [] when
 * BBT isn't reachable.
 */
export async function searchZoteroBBT(
  port: string = DEFAULT_ZOTERO_PORT,
  conditions: Array<[string, string, string]>,
  groupIds: number[] = [],
  limit = 20
): Promise<PartialCSLEntry[]> {
  const targets = groupIds.length ? groupIds : [1];
  const out: PartialCSLEntry[] = [];
  const seen = new Set<string>();

  for (const groupId of targets) {
    try {
      const data = await bbtPost(port, {
        jsonrpc: '2.0',
        method: 'item.search',
        params: [conditions, groupId],
      });
      if (!Array.isArray(data?.result)) continue;
      for (const raw of data.result) {
        const it = raw as { citekey?: string; 'citation-key'?: string };
        const id: string = it?.citekey ?? it?.['citation-key'] ?? '';
        if (!id || seen.has(id)) continue;
        seen.add(id);
        // Spread first, then overwrite the URI `id` with the citekey.
        out.push({ ...it, id, groupID: groupId } as PartialCSLEntry);
      }
    } catch (e) {
      debugLog('[sw:zotero-search] BBT item.search failed:', e);
    }
  }

  return out.slice(0, limit);
}

/**
 * Library-wide child rows for the presence index: every attachment (with its
 * top-level parent + contentType), every annotation (with its ATTACHMENT
 * parent), and every child note (with its top-level parent). One pass each —
 * NOT one request per item.
 */
export async function fetchLibraryChildRowsNative(
  port: string,
  libraryID: number
): Promise<{
  attachments: Array<{ itemKey: string; parentItem: string; contentType: string | null }>;
  annotations: Array<{ parentItem: string }>;
  notes: Array<{ parentItem: string }>;
} | null> {
  if (!(await isZoteroRunningNative(port))) return null;
  try {
    const att = await fetchItemsSinceNative(port, libraryID, 'attachment', 0);
    const ann = await fetchItemsSinceNative(port, libraryID, 'annotation', 0);
    const note = await fetchItemsSinceNative(port, libraryID, 'note', 0);
    const parentOf = (it: ZoteroItem): string => String(it?.data?.parentItem ?? '');
    return {
      attachments: att.items
        .map((it) => ({
          itemKey: String(it?.key ?? it?.data?.key ?? ''),
          parentItem: parentOf(it),
          contentType: (it?.data?.contentType ?? null),
        }))
        .filter((r) => r.itemKey && r.parentItem),
      annotations: ann.items
        .map((it) => ({ parentItem: parentOf(it) }))
        .filter((r) => r.parentItem),
      notes: note.items
        .map((it) => ({ parentItem: parentOf(it) }))
        .filter((r) => r.parentItem),
    };
  } catch {
    return null;
  }
}
