import {
	ancestorFolders,
	globToRegExp,
	IndexScope,
	parsePatternList,
	pathInScope,
} from '../index-scope';

describe('parsePatternList', () => {
	it('splits, trims, drops blanks and edge slashes', () => {
		expect(parsePatternList('_*, _7 Sources ,, /archive/ ')).toEqual([
			'_*',
			'_7 Sources',
			'archive',
		]);
	});

	it('treats an empty or missing value as no patterns', () => {
		expect(parsePatternList('')).toEqual([]);
		expect(parsePatternList(undefined)).toEqual([]);
	});
});

describe('globToRegExp', () => {
	it('matches within a segment for *', () => {
		expect(globToRegExp('_*').test('_1 General')).toBe(true);
		expect(globToRegExp('_*').test('_7 Sources')).toBe(true);
		expect(globToRegExp('_*').test('src')).toBe(false);
		expect(globToRegExp('_*').test('_1 General/nested')).toBe(false);
	});

	it('matches across segments for **', () => {
		expect(globToRegExp('_7 **').test('_7 Sources/Installed Sources')).toBe(true);
	});

	it('escapes regex metacharacters in literal folders', () => {
		expect(globToRegExp('A (B) [C].md').test('A (B) [C].md')).toBe(true);
	});
});

describe('ancestorFolders', () => {
	it('lists every parent folder, not the note', () => {
		expect(ancestorFolders('_7 Sources/Installed Sources/hub.md')).toEqual([
			'_7 Sources',
			'_7 Sources/Installed Sources',
		]);
	});

	it('has no ancestors for a root note', () => {
		expect(ancestorFolders('Root note.md')).toEqual([]);
	});
});

describe('IndexScope', () => {
	it('includes everything when the include list is empty', () => {
		expect(pathInScope('_1 General/a.md', '', '')).toBe(true);
		expect(pathInScope('Root note.md', '', '')).toBe(true);
	});

	it('includes only matching folders when a list is given', () => {
		expect(pathInScope('_2 Bibliographic notes/@x.md', '_*')).toBe(true);
		expect(pathInScope('_7 Sources/x.md', '_*')).toBe(true);
		expect(pathInScope('AI OS/Me.md', '_*')).toBe(false);
	});

	it('lets the exclude list win over the include list', () => {
		const scope = new IndexScope('_*', '_7 Sources');
		expect(scope.matches('_2 Bibliographic notes/@x.md')).toBe(true);
		expect(scope.matches('_7 Sources/Installed Sources/HW 1.md')).toBe(false);
		expect(scope.matches('AI OS/Me.md')).toBe(false);
	});

	it('excludes a nested folder by an ancestor pattern', () => {
		const scope = new IndexScope('_*', '_7 Sources/Installed Sources');
		expect(scope.matches('_7 Sources/Transcriptions/x.md')).toBe(true);
		expect(scope.matches('_7 Sources/Installed Sources/x/y.md')).toBe(false);
	});

	it('supports a wildcard exclude', () => {
		const scope = new IndexScope('', '*Sources*');
		expect(scope.matches('_7 Sources/x.md')).toBe(false);
		expect(scope.matches('_2 Bibliographic notes/x.md')).toBe(true);
	});
});
