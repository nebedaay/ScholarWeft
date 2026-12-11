import { syntaxTree } from '@codemirror/language';
import { tokenClassNodeProp } from '@codemirror/language';
import { RangeSetBuilder, StateEffect, StateField } from '@codemirror/state';
import {
  Decoration,
  DecorationSet,
  EditorView,
  ViewPlugin,
  ViewUpdate,
  WidgetType,
} from '@codemirror/view';
import { Tree } from '@lezer/common';
import {
  App,
  Keymap,
  editorInfoField,
  editorLivePreviewField,
} from 'obsidian';

import {
  RenderedCitation,
  SegmentType,
  CitationSegments,
  Segment,
  getCitationSegments,
  getCitations,
} from './parser/parser';
import { LinePart, splitGroupByLine } from './citationLines';
import { BibManager, FileCache } from './bib/bibManager';
import { matchRendered, onlyValType } from './citationMatch';
import {
  citationSpanClass,
  citationSpanAttributes,
  renderCitationContent,
} from './citationRender';
import { TooltipManager } from './tooltip';
import { getLitNoteForCitekey } from './lit-note';

const ignoreListRegEx = /code|math|templater|hashtag/;

const citeMark = (
  citekey: string,
  sourceFile: string | undefined,
  isResolved: boolean,
  isUnresolved: boolean,
  isGlobalOnly: boolean,
  noteIndex?: string
) => {
  const cls = ['cm-sw-citation', 'sw-citation'];

  if (isGlobalOnly) cls.push('is-global-only');
  else if (isResolved) cls.push('is-resolved');
  else if (isUnresolved) cls.push('is-unresolved');

  const attr: Record<string, string> = {
    'data-citekey': citekey,
    'data-source': sourceFile || '',
  };

  if (noteIndex) attr.noteIndex = noteIndex;

  return Decoration.mark({
    class: cls.join(' '),
    attributes: attr,
  });
};

const citeMarkFormatting = (type: string) => {
  return Decoration.mark({
    class: `cm-sw-citation-formatting ${type}`,
  });
};

const citeMarkExtra = (type: string) => {
  return Decoration.mark({
    class: `cm-sw-citation-extra ${type}`,
  });
};

export function editorTooltipHandler(manager: TooltipManager) {
  return EditorView.domEventHandlers(manager.getEditorTooltipHandler());
}

class CiteWidget extends WidgetType {
  app: App;
  cite: RenderedCitation;
  sourcePath?: string;
  linkText?: string;
  hasLitNote: boolean;
  isWikilink: boolean;
  memberStates: { key: string; isWikilink: boolean; hasLitNote: boolean }[];
  /** Per-citekey raw `.csl-entry` HTML for full-reference groups. */
  referenceHtml: string[];

  constructor(
    app: App,
    cite: RenderedCitation,
    sourcePath?: string,
    linkText?: string,
    hasLitNote = false,
    isWikilink = false,
    memberStates: { key: string; isWikilink: boolean; hasLitNote: boolean }[] = [],
    referenceHtml: string[] = []
  ) {
    super();
    this.app = app;
    this.cite = cite;
    this.sourcePath = sourcePath;
    this.linkText = linkText;
    this.hasLitNote = hasLitNote;
    this.isWikilink = isWikilink;
    this.memberStates = memberStates;
    this.referenceHtml = referenceHtml;
  }

  // Obsidian 1.13.x / CM: when eq() compares equal, RangeSet.compare treats
  // the point decoration as unchanged and CM skips rebuilding its DOM — so a
  // citation widget added when the cache lands stays invisible until a later
  // transaction (cursor move/scroll) forces a re-render. Returning false
  // forces CM to always treat the widget as changed and (re)create its DOM on
  // every recompute. The mkDeco memo guards against needless recomputes.
  eq(): boolean {
    return false;
  }

  toDOM() {
    const cls = citationSpanClass(this.cite);
    const attr = citationSpanAttributes(this.cite, this.sourcePath);
    return createSpan({ cls, attr }, (span) => {
      // Reference insertions are not links and carry no link/note classes.
      if (!this.cite.reference) {
        if (this.linkText) {
          span.addClass('is-link');
          // Use mousedown instead of click: in live preview CM synchronously
          // removes the widget from the DOM on mousedown (cursor moves inside),
          // so the click event never reaches our handler. Mousedown fires first.
          span.addEventListener('mousedown', (evt) => {
            if (evt.button !== 0) return;
            const newPane = Keymap.isModEvent(evt);
            window.setTimeout(() => {
              void this.app.workspace.openLinkText(
                this.linkText,
                this.sourcePath,
                newPane
              );
            }, 0);
          });
        }
        // "is-wikilink": the citation is a [[@key]] wikilink (vs a plain
        // [@citekey] bracket). "has-lit-note": a real literature note exists.
        if (this.isWikilink) span.addClass('is-wikilink');
        if (this.hasLitNote) span.addClass('has-lit-note');
      }

      // Content (rendered value / reference entries / per-member split) comes
      // from the SHARED `citationRender` module — identical to reading mode.
      const referenceLinks = this.cite.reference
        ? this.cite.citations.map(
            (c) =>
              getLitNoteForCitekey(c.id, this.sourcePath ?? '', this.app)
                ?.linkText ?? null
          )
        : undefined;
      span.appendChild(
        renderCitationContent({
          cite: this.cite,
          referenceHtml: this.referenceHtml,
          referenceLinks,
          memberStates: this.memberStates,
        })
      );

      // Reference entries are wrapped in internal-link anchors by the shared
      // renderer. CM removes the widget on mousedown, so handle navigation here
      // just as the citation click handler does.
      if (this.cite.reference) {
        span.addEventListener('mousedown', (evt) => {
          if (evt.button !== 0) return;
          const target = evt.target;
          if (!(target instanceof HTMLElement)) return;
          const anchor = target.closest('a.sw-reference-link');
          const linkText = anchor?.getAttribute('data-href');
          if (!linkText) return;
          const newPane = Keymap.isModEvent(evt);
          window.setTimeout(() => {
            void this.app.workspace.openLinkText(
              linkText,
              this.sourcePath ?? '',
              newPane
            );
          }, 0);
        });
      }
    });
  }

  ignoreEvent(): boolean {
    return false;
  }
}

const citeDeco = (
  app: App,
  cite: RenderedCitation,
  sourcePath?: string,
  linkText?: string,
  hasLitNote = false,
  isWikilink = false,
  memberStates: { key: string; isWikilink: boolean; hasLitNote: boolean }[] = [],
  referenceHtml: string[] = []
) =>
  Decoration.replace({
    widget: new CiteWidget(
      app,
      cite,
      sourcePath,
      linkText,
      hasLitNote,
      isWikilink,
      memberStates,
      referenceHtml
    ),
  });

function getCitationSignature(view: EditorView) {
  const {
    plugin: { settings },
  } = view.state.field(bibManagerField);

  const segments = getCitationSegments(
    view.state.doc.toString(),
    !settings.renderLinkCitations,
    settings.formatLinkAliases
  );

  return JSON.stringify(segments.map(onlyValType));
}

export const citeKeyPlugin = ViewPlugin.fromClass(
  class {
    view: EditorView;
    citationSignature: string;
    constructor(view: EditorView) {
      this.view = view;
      this.citationSignature = getCitationSignature(view);
    }
    update(update: ViewUpdate) {
      if (update.docChanged) {
        const nextSignature = getCitationSignature(update.view);
        if (nextSignature !== this.citationSignature) {
          this.citationSignature = nextSignature;
          void update.view.state.field(bibManagerField).plugin.processReferences();
        }
      }
    }
    mkDeco(): DecorationSet {
      const view = this.view;
      const bibManager = view.state.field(bibManagerField);
      const {
        plugin: { settings },
      } = bibManager;

      const obsView = view.state.field(editorInfoField);
      const citekeyCache = view.state.field(citeKeyCacheField);
      const isLivePreview =
        settings.renderCitations && view.state.field(editorLivePreviewField);

      // No cache for this file yet → live preview would paint per-segment
      // "raw" marks until the library finishes loading (several seconds).
      // Request a per-file render NOW (the same loop-guarded trigger reading
      // mode uses), so the active note builds its cache first — the user is
      // looking at it and may have just changed it.
      if (!citekeyCache && obsView?.file) {
        bibManager?.plugin?.requestPostProcessRender?.(obsView.file.path);
      }

      const b = new RangeSetBuilder<Decoration>();

      // Don't get the syntax tree until we have to
      let tree: Tree;

      const matched = new Set<RenderedCitation>();

      /**
       * Rebuild a merged reference run for ONE line: keep that line's citations
       * (their ids index the per-key CSL cache) and drop the other lines'.
       */
      const renderedForPart = (
        part: LinePart,
        merged: RenderedCitation
      ): RenderedCitation => {
        const segs = part.segs as CitationSegments;
        segs.reference = true;
        return {
          ...getCitations(segs),
          reference: true,
          val: '',
          note: merged.note,
          noteIndex: merged.noteIndex,
        };
      };

      /**
       * Emit the replace widget for one citation range. `segs` / `cite` cover
       * only the text between `start` and `end` (one line at most — the caller
       * splits multi-line runs with `splitGroupByLine`), so the decoration never
       * spans a line break.
       */
      const addWidget = (
        segs: Segment[],
        cite: RenderedCitation,
        start: number,
        end: number
      ) => {
        let linkText: string | undefined;
        let hasLitNote = false;
        let isWikilink = false;

        // Per-member state (one entry per key segment, in citation order):
        // whether that member is a [[@key]] wikilink and whether a literature
        // note exists for it. Lets the widget render a multi-work container with
        // per-member styling, so a glance at "[ (A); (B); (C) ]" shows which
        // works are linked / unlinked / unimported.
        const memberStates: {
          key: string;
          isWikilink: boolean;
          hasLitNote: boolean;
        }[] = [];

        // A citation is a "wikilink" when its syntax is [[@key]] rather than a
        // plain [@citekey] bracket. The syntax tree marks wikilink ranges with
        // the hmd-internal-link token. For single citations the CENTER of the
        // range lands inside the wikilink; for multi-work containers
        // ([ [[@a]]; [[@b]] ]) the center falls between the links, so probe
        // every key segment instead.
        let firstWikilinkTarget: string | undefined;

        // Determine which members are [[@key]] wikilinks by scanning the actual
        // document text of the citation range. (We cannot probe the syntax tree
        // at each key segment: the alias-expansion position map collapses ALL
        // container member positions onto the container's opening '[' —
        // verified — so resolveInner lands on a bare bracket, never on
        // hmd-internal-link.)
        const rangeText = view.state.sliceDoc(start, end);
        const wikilinkKeys = new Set<string>();
        // A citation wikilink is [[@key]] or [[@key|alias]]. A target like
        // "@key - transcription" (space after the key — the vault's convention
        // for derived files) is NOT a citation link, so the key must be
        // immediately followed by | or ].
        const wlRe = /\[\[@([^|\]\s]+)(?=[|\]])/g;
        let wm: RegExpExecArray | null;
        while ((wm = wlRe.exec(rangeText))) {
          wikilinkKeys.add(wm[1]);
          if (!firstWikilinkTarget) {
            const full = wm[0];
            const target = full.match(/^\[\[([^|\]]+)/)?.[1];
            firstWikilinkTarget = target ?? full;
          }
        }

        for (const seg of segs) {
          if (seg.type !== SegmentType.key) continue;
          const segIsLink = wikilinkKeys.has(seg.val);
          const resolved = getLitNoteForCitekey(
            seg.val,
            obsView?.file?.path ?? '',
            bibManager.plugin.app
          );
          memberStates.push({
            key: seg.val,
            isWikilink: segIsLink,
            hasLitNote: !!resolved,
          });
          if (segIsLink) isWikilink = true;
          if (resolved) hasLitNote = true;
        }
        if (firstWikilinkTarget) {
          linkText = firstWikilinkTarget;
        } else if (settings.renderCitationsAsLinks) {
          // Plain bracket citation: navigate to the first key's note when it
          // resolves, else the @citekey fallback.
          const first = memberStates[0];
          if (first) {
            linkText = first.hasLitNote ? first.key : '@' + first.key;
          }
        }

        // Full-reference groups render the CSL entry text (from the file's
        // cached bibliography) instead of the citation string.
        const referenceHtml = cite.reference
          ? cite.citations.map((c) => citekeyCache?.citeBibMap?.get(c.id) ?? '')
          : [];

        b.add(
          start,
          end,
          citeDeco(
            bibManager.plugin.app,
            cite,
            obsView?.file.path,
            linkText,
            hasLitNote,
            isWikilink,
            memberStates,
            referenceHtml
          )
        );
      };

      for (const { from, to } of view.visibleRanges) {
        const range = view.state.sliceDoc(from, to);
        const segments = getCitationSegments(
          range,
          !settings.renderLinkCitations,
          settings.formatLinkAliases
        );

        for (const match of segments) {
          if (!tree) tree = syntaxTree(view.state);
          const rendered = matchRendered(
            (citekeyCache?.citations ?? []).filter((c) => !matched.has(c)),
            match
          );

          if (rendered) {
            matched.add(rendered);
          }

          if (isLivePreview && rendered) {
            // A run merged ACROSS lines (one reference per line) is emitted as
            // one widget per line — CodeMirror forbids a plugin replace
            // decoration that covers a line break. See splitGroupByLine.
            const parts = splitGroupByLine(view.state.doc, match, from);

            // Show the raw source while the cursor/selection touches the run.
            // Checked once for the WHOLE run so a long reference list does not
            // flip half of itself back to raw text when the cursor sits in it.
            const runStart = from + match[0].from;
            const runEnd = from + match[match.length - 1].to;
            const selectionClear = view.state.selection.ranges.every((r) => {
              return (
                !(runStart >= r.from && runEnd <= r.to) &&
                !(
                  (r.from >= runStart && r.from <= runEnd) ||
                  (r.to >= runStart && r.to <= runEnd)
                )
              );
            });

            // Per-line widgets are only sound for REFERENCE groups: their
            // entries come from the per-citekey CSL cache, so each line's slice
            // renders exactly like reading mode. An in-text run split across
            // lines has a single rendered value for the whole run and nothing
            // per-member to slice, so it keeps the raw-text marks below (a
            // soft-wrapped citation run is rare; a broken reference list, one
            // entry per line, was the common case).
            if (selectionClear && (parts.length === 1 || rendered.reference)) {
              for (const part of parts) {
                addWidget(
                  part.segs,
                  parts.length === 1 ? rendered : renderedForPart(part, rendered),
                  part.from,
                  part.to
                );
              }
              continue;
            }
          }

          for (let i = 0, len = match.length; i < len; i++) {
            const part = match[i];
            const next = match[i + 1];
            const start = from + part.from;
            const end = from + part.to;

            const nodeProps = tree
              .resolveInner(start, 1)
              .type.prop(tokenClassNodeProp);

            if (nodeProps && ignoreListRegEx.test(nodeProps)) {
              break;
            }

            switch (part.type) {
              case SegmentType.key: {
                const isUnresolved =
                  !nodeProps?.includes('link') &&
                  citekeyCache?.unresolvedKeys.has(part.val);
                const isResolved = citekeyCache?.resolvedKeys.has(part.val);
                const isGlobalOnly = citekeyCache?.globalOnlyKeys?.has(part.val) ?? false;

                b.add(
                  start,
                  end,
                  citeMark(
                    part.val,
                    obsView?.file.path,
                    isResolved,
                    isUnresolved,
                    isGlobalOnly,
                    rendered?.note ? rendered.noteIndex.toString() : undefined
                  )
                );
                continue;
              }
              case SegmentType.at: {
                const isUnresolved =
                  !!next &&
                  !nodeProps?.includes('link') &&
                  citekeyCache?.unresolvedKeys.has(next.val);
                const isResolved =
                  !!next && citekeyCache?.resolvedKeys.has(next.val);
                const isGlobalOnly =
                  !!next && (citekeyCache?.globalOnlyKeys?.has(next.val) ?? false);

                const classes: string[] = [part.type];

                if (isGlobalOnly) classes.push('is-global-only');
                else if (isUnresolved) classes.push('is-unresolved');
                else if (isResolved) classes.push('is-resolved');

                b.add(start, end, citeMarkFormatting(classes.join(' ')));
                continue;
              }
              case SegmentType.curlyBracket:
              case SegmentType.bracket:
                b.add(start, end, citeMarkFormatting(part.type));
                continue;
              case SegmentType.separator:
              case SegmentType.suppressor:
              case SegmentType.prefix:
              case SegmentType.suffix:
              case SegmentType.locator:
              case SegmentType.locatorLabel:
              case SegmentType.locatorSuffix:
                b.add(start, end, citeMarkExtra(part.type));
                continue;
            }
          }
        }
      }

      return b.finish();
    }
  },
  {
    // Compute decorations on demand in the facet itself, rather than caching
    // them in the plugin and returning the cached field.
    //
    // Obsidian 1.13.x / CM: the view pipeline reads the decorations facet
    // (ViewState.update → updateDeco → d(this.view)) BEFORE it runs plugin
    // update() methods (updatePlugins). With the old approach (setting
    // this.decorations inside update()), the facet read the PREVIOUS set on
    // the transaction that landed the citation cache — so the replace-widgets
    // were added one render late and CM skipped the DOM update entirely
    // (changedRanges was empty). Widgets only appeared after a subsequent
    // transaction (e.g. a cursor move) forced a re-render.
    //
    // Computing here means the facet always reflects the CURRENT state
    // (doc, cache field, selection) at the moment CM renders.
    decorations: (v) => v.mkDeco(),
  }
);

export const setCiteKeyCache = StateEffect.define<FileCache>();
export const citeKeyCacheField = StateField.define<FileCache>({
  create(state) {
    const obsView = state.field(editorInfoField);
    const bibManager = state.field(bibManagerField);

    // Lazy-hydrate from the persisted render cache so live preview paints
    // with formatted citations on the FIRST frame (no raw [@key] flash).
    // getCacheForPath is synchronous (mtime + library version check) and
    // reuses the fast replay when valid.
    if (obsView?.file && bibManager) {
      return bibManager.getCacheForPath(obsView.file.path);
    }

    return null;
  },
  update(state, tr) {
    for (const e of tr.effects) {
      if (e.is(setCiteKeyCache)) {
        state = e.value;
      }
    }

    return state;
  },
});

export const bibManagerField = StateField.define<BibManager>({
  create() {
    return null;
  },
  update(state) {
    return state;
  },
});
