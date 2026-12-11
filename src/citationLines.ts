/**
 * Line-splitting for live-preview citation widgets.
 *
 * CodeMirror rejects a plugin-provided replace decoration that covers a line
 * break ("Decorations that replace line breaks may not be specified via
 * plugins"). A reference list written one entry per line
 *
 *     [[@a|ref]]
 *     [[@b|ref]]
 *
 * is ONE citation group (`mergeAdjacentGroups` in the parser), and its
 * replacement range spans the newline — the thrown RangeError aborts the whole
 * decoration pass, so every citation in the note disappears from live preview
 * (and the note's sections appear to vanish). Emitting one widget per line
 * keeps each replacement line-local.
 *
 * The synthetic `;` separator that the merge inserts sits ON the line break
 * (`from` = end of the previous line, `to` = start of the next): it has no
 * place in either line's rewritten text and is dropped.
 *
 * Kept in its own module (no Obsidian / bib imports) so it can be unit-tested
 * without standing up the whole plugin.
 */
import { Text } from '@codemirror/state';

import { Segment, SegmentType } from './parser/parser';

/** One line's slice of a citation run that was merged across lines. */
export interface LinePart {
  /** The group's segments that start on this line (positions absolute). */
  segs: Segment[];
  /** Absolute document range the widget replaces (never spans a line). */
  from: number;
  to: number;
  /** 1-based line number (`Text.lineAt`), used only to bucket segments. */
  line: number;
}

/**
 * Split a merged citation group into per-line parts.
 *
 * `offset` is the absolute document position of `group`'s `from: 0` — the
 * group's segment positions are relative to the parsed slice (a visible range),
 * not to the document.
 *
 * Returns the group's line-local ranges in document order, with empty parts
 * removed (a group can leave a line with nothing but a cross-line separator).
 */
export function splitGroupByLine(
  doc: Text,
  group: Segment[],
  offset: number
): LinePart[] {
  const parts: LinePart[] = [];

  for (const seg of group) {
    const segFrom = offset + seg.from;
    const line = doc.lineAt(segFrom);
    // A segment that ends on a LATER line is the synthetic separator; leave it
    // out of every part rather than clamping it into the previous line.
    if (seg.type === SegmentType.separator && offset + seg.to > line.to) {
      continue;
    }

    let part = parts[parts.length - 1];
    if (!part || part.line !== line.number) {
      part = { segs: [], from: segFrom, to: segFrom, line: line.number };
      parts.push(part);
    }

    const segTo = Math.min(offset + seg.to, line.to);
    part.segs.push({ ...seg, from: segFrom, to: segTo });
    part.from = Math.min(part.from, segFrom);
    part.to = Math.max(part.to, segTo);
  }

  return parts.filter((p) => p.to > p.from);
}
