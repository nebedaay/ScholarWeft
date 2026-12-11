/**
 * Live preview can only render a citation with a REPLACE decoration, and
 * CodeMirror refuses a plugin replace decoration that covers a line break
 * ("Decorations that replace line breaks may not be specified via plugins").
 *
 * The parser merges contiguous citations into one group, including across a
 * single newline, so a reference list written one entry per line
 *
 *     [[@a|ref]]
 *     [[@b|ref]]
 *
 * arrives as ONE group spanning two lines. Emitting it as one widget throws and
 * aborts the whole decoration pass (every citation in the note disappears), so
 * the editor extension splits the group per line. These tests pin that split:
 * no part may cross a line break, and each part must carry its own citations.
 */
import { EditorState, Text } from '@codemirror/state';
import { Decoration, DecorationSet, EditorView, ViewPlugin, WidgetType } from '@codemirror/view';

import { splitGroupByLine } from '../citationLines';
import { getCitationSegments, getCitations } from '../parser/parser';

const partsFor = (text: string) => {
  const doc = Text.of(text.split('\n'));
  const groups = getCitationSegments(text, false, true);
  expect(groups).toHaveLength(1);
  return splitGroupByLine(doc, groups[0], 0);
};

const keysPerPart = (text: string): string[][] =>
  partsFor(text).map((p) => getCitations(p.segs).citations.map((c) => c.id));

/** Every part must sit inside a single line — the whole point of the split. */
const expectLineLocal = (text: string) => {
  const doc = Text.of(text.split('\n'));
  for (const part of partsFor(text)) {
    expect(doc.lineAt(part.from).number).toBe(doc.lineAt(part.to).number);
    expect(part.from).toBeLessThan(part.to);
  }
};

describe('live-preview citation line splitting', () => {
  it('keeps a single-line group as one part covering the whole citation', () => {
    const text = '[[@a|ref]]';
    const parts = partsFor(text);
    expect(parts).toHaveLength(1);
    expect(parts[0].from).toBe(0);
    expect(parts[0].to).toBe(text.length);
  });

  it('splits a two-line reference list per line', () => {
    const text = '[[@a|ref]]\n[[@b|ref]]';
    expect(keysPerPart(text)).toEqual([['a'], ['b']]);
    expectLineLocal(text);
  });

  it('splits a long reference list per line', () => {
    const text = [
      '[[@a|ref]]',
      '[[@b|ref]]',
      '[[@c|ref]]',
      '[[@d|ref]]',
    ].join('\n');
    expect(keysPerPart(text)).toEqual([['a'], ['b'], ['c'], ['d']]);
    expectLineLocal(text);
  });

  it('does not leak the synthetic separator into a line part', () => {
    // mergeAdjacentGroups inserts a `;` separator ON the line break; a part's
    // segments must not contain it (it would render as stray punctuation).
    const text = '[[@a|ref]]\n[[@b|ref]]';
    for (const part of partsFor(text)) {
      expect(part.segs.some((s) => s.type === 'separator')).toBe(false);
    }
  });

  it('keeps spaces separating citations on one line in one part', () => {
    const text = '[[@a]] [[@b]]';
    expect(keysPerPart(text)).toEqual([['a', 'b']]);
    expect(partsFor(text)).toHaveLength(1);
  });

  it('accounts for the slice offset of a visible range', () => {
    const doc = Text.of(['# Heading', '', '[[@a|ref]]', '[[@b|ref]]'].join('\n').split('\n'));
    const source = doc.toString();
    const from = source.indexOf('[[@a');
    const slice = source.slice(from);
    const groups = getCitationSegments(slice, false, true);
    expect(groups).toHaveLength(1);

    const parts = splitGroupByLine(doc, groups[0], from);
    expect(parts).toHaveLength(2);
    for (const part of parts) {
      expect(doc.lineAt(part.from).number).toBe(doc.lineAt(part.to).number);
    }
    expect(parts.map((p) => source.slice(p.from, p.to))).toEqual([
      '[[@a|ref]]',
      '[[@b|ref]]',
    ]);
  });
});

/**
 * The platform constraint that makes the split necessary, exercised against a
 * REAL CodeMirror view: a plugin-provided replace decoration may not cover a
 * line break. The negative control proves the fixture is meaningful; the
 * positive one proves the split's output is actually accepted.
 */
describe('the CodeMirror constraint behind the split', () => {
  class FakeWidget extends WidgetType {
    toDOM() {
      return document.createElement('span');
    }
  }

  const viewWith = (doc: string, ranges: Array<[number, number]>) => {
    const state = EditorState.create({
      doc,
      extensions: [
        ViewPlugin.fromClass(
          class {
            decorations: DecorationSet;
            constructor() {
              this.decorations = Decoration.set(
                ranges.map(([from, to]) =>
                  Decoration.replace({ widget: new FakeWidget() }).range(from, to)
                )
              );
            }
          },
          { decorations: (v) => v.decorations }
        ),
      ],
    });
    return () => new EditorView({ state, parent: document.createElement('div') });
  };

  it('rejects ONE decoration covering the whole merged reference list', () => {
    const text = '[[@a|ref]]\n[[@b|ref]]';
    expect(viewWith(text, [[0, text.length]])).toThrow(/line break/i);
  });

  it('accepts the split as one decoration per line', () => {
    const text = '[[@a|ref]]\n[[@b|ref]]';
    const ranges = partsFor(text).map(
      (p) => [p.from, p.to] as [number, number]
    );
    expect(viewWith(text, ranges)).not.toThrow();
  });
});

