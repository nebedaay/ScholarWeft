/**
 * Deciding which notes are scanned for citations.
 *
 * ScholarWeft keeps a persistent index of every note that contains a citekey,
 * so vault-wide features ("create notes for cited works lacking notes") never
 * have to re-read the whole vault. The index used to be hardcoded to folders
 * whose name starts with `_N` — that is one vault's convention, not a general
 * one. Instead the user names the folders in settings with glob patterns:
 *
 *   - Include: `_*` (empty = every folder is eligible)
 *   - Exclude: `_7 Sources` (always wins over the include list)
 *
 * A pattern is matched against every ancestor folder of the note (the note's
 * own folder and each of its parents), so `_7 Sources` covers everything under
 * it and `_*` covers a top-level `_1 General/…` tree. `*` matches within one
 * path segment, `**` matches across segments, and `?` matches one character.
 * This module is pure (no Obsidian imports) so it is unit-tested directly.
 */

/** Split a comma-separated setting into individual, trimmed patterns. */
export function parsePatternList(raw?: string): string[] {
	return (raw ?? '')
		.split(',')
		.map((s) => s.trim().replace(/^\/+|\/+$/g, ''))
		.filter(Boolean);
}

/** Compile one glob (with `*`, `**`, `?`) into an anchored RegExp. */
export function globToRegExp(glob: string): RegExp {
	let source = '';
	for (let i = 0; i < glob.length; i++) {
		const ch = glob[i];
		if (ch === '*') {
			if (glob[i + 1] === '*') {
				source += '.*';
				i++;
				while (glob[i + 1] === '*') i++;
			} else {
				source += '[^/]*';
			}
		} else if (ch === '?') {
			source += '[^/]';
		} else {
			source += ch.replace(/[.+^${}()|[\]\\]/g, '\\$&');
		}
	}
	return new RegExp(`^${source}$`);
}

/** Every ancestor folder path of a note path, excluding the note itself. */
export function ancestorFolders(path: string): string[] {
	const segments = path.split('/').filter(Boolean);
	const out: string[] = [];
	for (let i = 1; i < segments.length; i++) {
		out.push(segments.slice(0, i).join('/'));
	}
	return out;
}

/** A compiled include/exclude pair, reusable across a vault scan. */
export class IndexScope {
	private readonly include: RegExp[];
	private readonly exclude: RegExp[];

	constructor(includeRaw?: string, excludeRaw?: string) {
		this.include = parsePatternList(includeRaw).map(globToRegExp);
		this.exclude = parsePatternList(excludeRaw).map(globToRegExp);
	}

	private anyMatch(patterns: RegExp[], folders: string[]): boolean {
		if (patterns.length === 0) return false;
		for (const pattern of patterns) {
			for (const folder of folders) {
				if (pattern.test(folder)) return true;
			}
		}
		return false;
	}

	/** True when the note at `path` belongs to the configured index scope. */
	matches(path: string): boolean {
		const folders = ancestorFolders(path);
		const included =
			this.include.length === 0 || this.anyMatch(this.include, folders);
		if (!included) return false;
		return !this.anyMatch(this.exclude, folders);
	}
}

/** Convenience wrapper for one-off checks; prefer caching an `IndexScope`. */
export function pathInScope(
	path: string,
	includeRaw?: string,
	excludeRaw?: string
): boolean {
	return new IndexScope(includeRaw, excludeRaw).matches(path);
}
