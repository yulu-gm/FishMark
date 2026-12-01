import {
  defaultKeymap,
  history,
  historyKeymap,
  undo,
  redo
} from "@codemirror/commands";
import {
  Annotation,
  ChangeSet,
  EditorSelection,
  EditorState,
  findClusterBreak,
  StateEffect,
  StateField,
  Transaction,
  type TransactionSpec,
  type ChangeSpec,
  type Extension
} from "@codemirror/state";
import {
  type DecorationSet,
  EditorView,
  ViewPlugin,
  type ViewUpdate,
  keymap
} from "@codemirror/view";

import { createEditorDerivedSnapshotFromCache, planNormalizeOrderedListScopes, planPointerSelection, planTableUpdateCell, readTableSnapshot, reselectEditorSemanticContext } from "@fishmark/editor-model";
import { tableHistory, tableCellSelectionField, tableCellInput, tableCellSelection, tableInputUserEvent } from "../table-history";
import { createCanonicalSeparatorField } from "../canonical-separators";
import { createPairedInputExtension, pairedInputSelection, pairedInputTransaction, pairingOptions } from "../paired-input";
import { deleteBracketPair } from "@codemirror/autocomplete";
import {
  createMarkdownEditorViewModeExtension,
  getMarkdownEditorViewMode,
  setMarkdownEditorViewModeEffect,
  type EditorViewMode
} from "../editor-view-mode";
import {
  finishCompositionEffect,
  readCompositionState,
  readEditorStructureCache
} from "../transaction-adapter";
import {
  childrenOf,
  isMarkdownLeafNode,
  type InlineASTNode,
  type InlineLink,
  type InlineRoot,
  type MarkdownNode
} from "@fishmark/markdown-engine";
import { createDocumentStructureCache } from "@fishmark/markdown-engine";

import {
  type ActiveBlockSelection,
  type ActiveBlockState,
  type EditorDerivedSnapshot
} from "@fishmark/editor-model";
import {
  createSemanticCommandBindings,
  planSemanticEnter,
  planSemanticBackspace,
  planSemanticDelete,
  planSemanticTab,
  planSemanticShiftTab,
  planSemanticArrow,
  type SemanticCommandBindings
} from "../semantic-keypress";
import {
  runListMoveLineDown,
  runListMoveLineUp
} from "../list-commands";
import { runMarkdownHardBreak } from "../codemirror-markdown-commands";
import {
  runTableInsertRowBelow,
  runTableMoveDown,
  runTableMoveDownOrExit,
  runTableMoveLeft,
  runTableMoveRight,
  runTableMoveUp,
  runTableNextCell,
  runTablePreviousCell,
  runTableSelectCell,
  runTablePasteCells,
  runTableUpdateCell
} from "../table-commands";
import {
  createEditorDerivedState,
  type EditorDerivedState
} from "@fishmark/editor-model";
import { createHeadingPresentationExtension, headingMarkerAt, progressiveMarkerAt, headingMarkerIsVisible, hiddenInlinePointerBoundary, inlineElementAt, inlineElementIsVisible, readHeadingPresentation, revealHeadingMarkerEffect, setHeadingPresentationEffect, type HeadingPresentationMode } from "../heading-marker-presentation";
import { deriveInactiveBlockDecorationsState } from "../derived-state/inactive-block-decorations";
import { readTableContext, type TablePosition } from "../table-context";
import { createGroupedShortcutKeymaps } from "../markdown-shortcuts";
import {
  type TableWidgetCallbacks
} from "../decorations";
import { createSelectionScopedBlockDecorations } from "../decorations/block-decorations";
import { readTableWidgetHeightEstimate } from "../decorations/table-widget";
import {
  INACTIVE_INLINE_LINK_HREF_ATTRIBUTE,
  INACTIVE_INLINE_LINK_SELECTOR
} from "../decorations/inline-decorations";
import {
  INACTIVE_INLINE_FOOTNOTE_REFERENCE_IDENTIFIER_ATTRIBUTE,
  INACTIVE_INLINE_FOOTNOTE_REFERENCE_SELECTOR
} from "../decorations/footnote-widgets";
import { subscribeCodeHighlightParserLoaded } from "../decorations/code-highlight-language-loader";
import {
  normalizeHiddenSelectionAnchor,
  normalizeStructuralBlankSelectionAnchor
} from "@fishmark/editor-model";
import { resolveArrowUp, resolveArrowDown, resolvePointerSelectionAnchor as resolveBlockPointerSelectionAnchor } from "../interactions";
import { readVerticalLayout, structuralCursor } from "../interactions/vertical-navigation";
import { type EditorRevealIntent } from "../viewport-reveal";
import { clearTableCaretReveal, noteTableCaretReveal, revealTableCaret } from "../table-caret-reveal";

export type CreateFishMarkMarkdownExtensionsOptions = {
  readAcknowledgedRevision?: () => number | null;
  readObservedRevision?: () => number | null;
  // The host receives the bound semantic command surface so its own command API (menu, toolbar,
  // test driver, controller press helpers) runs the same decisions as the keymap.
  onSemanticCommands?: (commands: SemanticCommandBindings) => void;
  onContentChange: (doc: string) => void;
  onActiveBlockChange?: (state: ActiveBlockState) => void;
  onBlockDecorationsBuilt?: () => void;
  onBlur?: () => void;
  onOpenLink?: (href: string) => void;
  // Scrollbar geometry belongs to the host; exclude its native gestures before
  // recording Markdown pointer intent or moving selection/focus.
  scrollbarPointerAxis?: (event: MouseEvent, editor: HTMLElement) => "vertical" | "horizontal" | null;
  resolveImagePreviewUrl?: (href: string | null) => string | null;
  headingPresentationMode?: HeadingPresentationMode;
  onUserEditIntent?: () => void;
  viewMode?: EditorViewMode;
};

type MarkdownExtensionRuntime = {
  activeBlockState: ActiveBlockState;
  editorDerivedState: EditorDerivedState;
  blockDecorationSignature: string;
  hasEditorFocus: boolean;
  hasPendingDerivedStateFlush: boolean;
};

const createSelectionSnapshot = (state: EditorState): ActiveBlockSelection => ({
  anchor: state.selection.main.anchor,
  head: state.selection.main.head
});

const forceRefreshMarkdownDecorationsEffect = StateEffect.define<null>();
const orderedListNormalizationAnnotation = Annotation.define<boolean>();
const hiddenMarkerSelectionNormalizationAnnotation = Annotation.define<boolean>();
const structuralNavigationSelectionNormalizationAnnotation = Annotation.define<boolean>();
const blockPointerDragThresholdPx = 3;

export function createFishMarkMarkdownExtensions(
  options: CreateFishMarkMarkdownExtensionsOptions
): Extension[] {
  const initialSelection = {
    anchor: 0,
    head: 0
  };
  // The empty document boundary has no editor state yet, so it builds its own canonical cache.
  // Every later read reuses the view's structure cache instead of parsing the source again.
  const initialEditorDerivedState = createEditorDerivedState({
    snapshot: createEditorDerivedSnapshotFromCache(createDocumentStructureCache("")),
    selection: initialSelection
  });
  let tableInteractionView: EditorView | null = null;
  let pendingTableComposition: { position: TablePosition; text: string; source: string; generation: number } | null = null;
  let pointerEntry: { state: EditorState; hadFocus: boolean; mapEdges: boolean } | null = null;
  const runtime: MarkdownExtensionRuntime = {
    activeBlockState: initialEditorDerivedState.activeBlockState,
    editorDerivedState: initialEditorDerivedState,
    blockDecorationSignature: "",
    hasEditorFocus: false,
    hasPendingDerivedStateFlush: false
  };

  const setBlockDecorationsEffect = StateEffect.define<DecorationSet>();
  const groupedShortcutKeymaps = createGroupedShortcutKeymaps(() => runtime.activeBlockState);
  const canOpenExternalLink = typeof options.onOpenLink === "function";

  // Every command uses the model. The host observes the final transaction for transport, including
  // normalizations and native input; requesting this surface does not opt into a different engine.
  const semanticCommands = createSemanticCommandBindings({
        ...(options.readAcknowledgedRevision === undefined
          ? {}
          : { readAcknowledgedRevision: options.readAcknowledgedRevision }),
        ...(options.readObservedRevision === undefined
          ? {}
          : { readObservedRevision: options.readObservedRevision })
      });

  if (semanticCommands !== null) {
    options.onSemanticCommands?.(semanticCommands);
  }

  const readStateSnapshot = (state: EditorState): EditorDerivedSnapshot =>
    createEditorDerivedSnapshotFromCache(readEditorStructureCache(state));

  const createLiveEditorDerivedState = (state: EditorState): EditorDerivedState => {
    const snapshot = createEditorDerivedSnapshotFromCache(readEditorStructureCache(state));
    const derived = createEditorDerivedState({ snapshot, selection: createSelectionSnapshot(state),
      previousTableCursor: runtime.activeBlockState.tableCursor });
    const target = state.field(tableCellSelectionField, false);
    if (target?.tableStartOffset !== undefined && state.selection.main.empty) {
      const line = snapshot.lineAt(target.tableStartOffset);
      const node = line?.nodeId ? snapshot.nodeById(line.nodeId) : null;
      if (node?.kind === "table" && node.data.kind === "table") {
        const cell = target.row === 0 ? node.data.header[target.column] : node.data.rows[target.row - 1]?.[target.column];
        if (cell) {
          const cursor = { mode: "inside" as const, tableNodeId: node.id, tableStartOffset: target.tableStartOffset,
            row: target.row, column: target.column, offsetInCell: Math.min(target.offsetInCell ?? 0, cell.text.length) };
          return { ...derived, tableCursor: cursor, activeBlockState: { ...derived.activeBlockState, tableCursor: cursor } };
        }
      }
    }
    return derived;
  };

  const createLiveActiveBlockState = (state: EditorState): ActiveBlockState =>
    createLiveEditorDerivedState(state).activeBlockState;

  const isTableCellEditor = (element: Element | null): element is HTMLElement =>
    element instanceof HTMLElement && element.classList.contains("cm-table-widget-input");

  const resolveFallbackPointerSelectionAnchor = (
    view: EditorView,
    target: EventTarget | null,
    event: MouseEvent
  ): number | null => {
    const targetElement = target instanceof Element ? target : null;

    if (!targetElement || !view.dom.contains(targetElement)) {
      return null;
    }

    const lineElement = targetElement.closest(".cm-line");
    const hasPointerCoordinates = event.clientX !== 0 || event.clientY !== 0;

    if (hasPointerCoordinates && !isBlankTableSideGutterClick(view, lineElement, event.clientY)) {
      const positionAtCoords = view.posAtCoords({
        x: event.clientX,
        y: event.clientY
      });

      if (typeof positionAtCoords === "number") {
        return positionAtCoords;
      }
    }

    if (!(lineElement instanceof HTMLElement)) {
      return null;
    }

    try {
      return view.posAtDOM(lineElement, 0);
    } catch {
      return null;
    }
  };

  const isBlankTableSideGutterClick = (
    view: EditorView,
    lineElement: Element | null,
    clientY: number
  ): boolean => {
    if (lineElement) {
      return false;
    }

    return Array.from(view.dom.querySelectorAll<HTMLElement>(".cm-table-widget")).some((table) => {
      const rect = table.getBoundingClientRect();

      return clientY >= rect.top && clientY <= rect.bottom;
    });
  };

  const focusTableCellEditor = (
    view: EditorView,
    target: TablePosition,
    options?: { restoreSelection?: boolean; revealIntent?: EditorRevealIntent }
  ) => {
    const focusOwner = view.dom.ownerDocument.activeElement;
    queueMicrotask(() => {
      // 已排队的光标转移不能折叠后来产生的搜索或其他范围选区。
      if (tableInteractionView !== view || !view.state.selection.main.empty) return;
      const currentFocus = view.dom.ownerDocument.activeElement;
      // 排队后用户已转到另一个外部控件时放弃焦点；DOM 重建退回 body 不算主动转移。
      if (currentFocus !== focusOwner && currentFocus !== view.dom.ownerDocument.body &&
          currentFocus !== null && !view.dom.contains(currentFocus)) return;
      const liveActiveState = createLiveActiveBlockState(view.state);
      const liveCursor = liveActiveState.tableCursor;

      if (
        liveCursor?.mode !== "inside" ||
        liveCursor.tableStartOffset !== target.tableStartOffset ||
        liveCursor.row !== target.row ||
        liveCursor.column !== target.column
      ) {
        return;
      }

      const editor = findTableCellEditor(view, liveCursor);

      if (!editor) {
        return;
      }

      const contentLength = readTableCellText(editor).length;
      const nextOffset = Math.max(
        0,
        Math.min(liveCursor.offsetInCell ?? target.offsetInCell ?? contentLength, contentLength)
      );

      const domSelection = editor.ownerDocument.getSelection();
      const hasOwnedSelection = domSelection !== null && domSelection.rangeCount > 0 &&
        domSelection.anchorNode !== null && editor.contains(domSelection.anchorNode) &&
        domSelection.focusNode !== null && editor.contains(domSelection.focusNode);
      const shouldRestoreSelection = options?.restoreSelection !== false ||
        editor.ownerDocument.activeElement !== editor || !hasOwnedSelection;

      if (shouldRestoreSelection) {
        setTableCellSelection(editor, nextOffset);
        editor.focus({ preventScroll: true });
        setTableCellSelection(editor, nextOffset);
      }

      noteTableCaretReveal(view, editor, nextOffset, options?.revealIntent ?? "nearest");
    });
  };

  const findTableCellEditor = (view: EditorView, target: Required<TablePosition>): HTMLElement | null => {
    const tableRoot = Array.from(view.dom.querySelectorAll<HTMLElement>(".cm-table-widget")).find(
      (root) => root.dataset.tableStartOffset === String(target.tableStartOffset)
    );

    return tableRoot?.querySelector<HTMLElement>(
      `[data-table-cell="${target.row}:${target.column}"]`
    ) ?? null;
  };

  const readTableCellText = (editor: HTMLElement) => editor.textContent ?? "";

  const setTableCellSelection = (editor: HTMLElement, offset: number) => {
    const documentSelection = editor.ownerDocument.getSelection();

    if (!documentSelection) {
      return;
    }

    const contentLength = readTableCellText(editor).length;
    const clampedOffset = Math.max(0, Math.min(offset, contentLength));
    const { node, nodeOffset } = resolveTableCellSelectionTarget(editor, clampedOffset);
    const range = editor.ownerDocument.createRange();

    range.setStart(node, nodeOffset);
    range.collapse(true);
    documentSelection.removeAllRanges();
    documentSelection.addRange(range);
  };

  const resolveTableCellSelectionTarget = (
    editor: HTMLElement,
    offset: number
  ): { node: Node; nodeOffset: number } => {
    const walker = editor.ownerDocument.createTreeWalker(editor, NodeFilter.SHOW_TEXT);
    let consumed = 0;
    let currentNode = walker.nextNode();

    while (currentNode) {
      const textLength = currentNode.textContent?.length ?? 0;

      if (consumed + textLength >= offset) {
        return {
          node: currentNode,
          nodeOffset: offset - consumed
        };
      }

      consumed += textLength;
      currentNode = walker.nextNode();
    }

    return {
      node: editor,
      // 空单元格没有文本节点；源偏移 0 必须位于占位 BR 前，避免破坏下一次原生 IME 合成区。
      nodeOffset: offset === 0 ? 0 : editor.childNodes.length
    };
  };

  const focusTableCellFromActiveState = (view: EditorView, activeState: ActiveBlockState) => {
    const tableContext = readTableContext(view.state, activeState);

    if (!tableContext) {
      return;
    }

    focusTableCellEditor(view, tableContext.position);
  };

  const selectTablePosition = (view: EditorView, position: TablePosition, scrollIntoView = true) =>
    runTableSelectCell(view, createLiveActiveBlockState(view.state), position, { scrollIntoView });

  const syncTableInteractionFocus = (
    view: EditorView,
    nextActiveState = createLiveActiveBlockState(view.state),
    options?: { force?: boolean }
  ) => {
    const activeElement = document.activeElement;
    const focusWithinEditor = activeElement instanceof Node && view.dom.contains(activeElement);

    if (!options?.force && !focusWithinEditor && !view.hasFocus) {
      return;
    }

    if (nextActiveState.tableCursor?.mode === "inside") {
      if (!options?.force && isTableCellEditor(activeElement)) {
        return;
      }

      focusTableCellFromActiveState(view, nextActiveState);
      return;
    }

    if (isTableCellEditor(activeElement)) {
      view.focus();
    }
  };

  const runTableCallbackAction = (
    position: TablePosition,
    action: (view: EditorView, activeState: ActiveBlockState) => boolean,
    options?: {
      reseatSelection?: boolean;
      syncFocus?: boolean;
    }
  ) => {
    if (!tableInteractionView) {
      return;
    }

    if (options?.reseatSelection !== false) {
      selectTablePosition(tableInteractionView, position);
    }

    if (!action(tableInteractionView, createLiveActiveBlockState(tableInteractionView.state))) {
      return;
    }

    if (options?.syncFocus !== false) {
      syncTableInteractionFocus(
        tableInteractionView,
        createLiveActiveBlockState(tableInteractionView.state),
        { force: true }
      );
    }
  };

  const tableWidgetCallbacks: TableWidgetCallbacks = {
    isReadOnly: () => tableInteractionView?.state.readOnly ?? false,
    pairInput(position, text, selection, input) {
      // 普通字符直接走原生输入，避免长文每次键入都构造无用投影。
      if (input !== null && (input.length !== 1 || !"()[]{}\"'_*`$".includes(input))) return null;
      const view = tableInteractionView;
      if (!view || view.state.readOnly || view.compositionStarted || readCompositionState(view.state).active) return null;
      const state = view.state;
      const options = state.facet(pairingOptions);
      if (!options.autoPairBrackets && !options.autoPairMarkdown) return null;
      const context = semanticCommands.adapter.readSemanticContext(state);
      const offset = position.tableStartOffset;
      const tableContext = offset === undefined ? context : reselectEditorSemanticContext(context, { anchor: offset, head: offset });
      const data = readTableSnapshot(tableContext)?.node.data;
      if (data?.kind !== "table") return null;
      const cell = position.row === 0 ? data.header[position.column] : data.rows[position.row - 1]?.[position.column];
      if (!cell || cell.text !== text) return null;

      // 单次投影保留 CM 的闭括号标记，并去掉表格边界和管道转义；不保存第二份文档或历史。
      const from = cell.content.startOffset, to = cell.content.endOffset;
      const projectionEdits: ChangeSpec[] = [{ from: 0, to: from }, { from: to, to: state.doc.length }];
      const raw = state.sliceDoc(from, to);
      for (let index = 0; index < raw.length - 1; index++) {
        if (raw[index] === "\\" && raw[index + 1] === "|") {
          projectionEdits.push({ from: from + index, to: from + index + 1 });
          index++;
        }
      }
      const projection = state.update({ changes: projectionEdits, selection, filter: false,
        annotations: Transaction.addToHistory.of(false) }).state;
      if (projection.doc.toString() !== text) return null;
      const paired = input === null ? (() => {
        let result: Transaction | null = null;
        deleteBracketPair({ state: projection, dispatch: transaction => { result = transaction; } });
        return result;
      })() : pairedInputTransaction(projection, input);
      if (!paired) return null;

      const nextText = paired.newDoc.toString();
      const nextSelection = paired.newSelection.main;
      const target = { ...position, offsetInCell: nextSelection.head };
      // 所有实际内容变化仍由模型建计划，尤其不能直接在缺失格的共享 offset 插入字符。
      const plan = planTableUpdateCell(tableContext, { ...target, offsetInCell: 0 }, nextText);
      if (!plan) return null;
      const changes = state.changes(plan.edits);
      const nextDoc = changes.apply(state.doc);
      const start = plan.selection.anchor;
      const escaped = nextText.replace(/\|/gu, "\\|");
      const embeddingEdits: ChangeSpec[] = [
        { from: 0, insert: nextDoc.sliceString(0, start) },
        { from: nextText.length, insert: nextDoc.sliceString(start + escaped.length) }
      ];
      for (let index = 0; index < nextText.length; index++) {
        if (nextText[index] === "|") embeddingEdits.push({ from: index, insert: "\\" });
      }
      const embedding = ChangeSet.of(embeddingEdits, nextText.length);
      const sourceOffset = (local: number) => start + nextText.slice(0, local).replace(/\|/gu, "\\|").length;
      const changed = nextDoc.toString() !== state.doc.toString();
      const userEvent = tableInputUserEvent(input === null ? "deleteContentBackward" : "insertText");
      view.dispatch({
        ...(changed ? { changes } : {}),
        selection: { anchor: sourceOffset(nextSelection.anchor), head: sourceOffset(nextSelection.head) },
        effects: StateEffect.mapEffects(paired.effects, embedding),
        annotations: [pairedInputSelection.of(true), changed
          ? tableCellInput.of({ ...target, userEvent }) : tableCellSelection.of(target)],
        userEvent: changed ? userEvent : "select"
      });
      return { anchor: nextSelection.anchor, head: nextSelection.head };
    },
    history(direction) {
      if (!tableInteractionView || tableInteractionView.state.readOnly || readCompositionState(tableInteractionView.state).active) return;
      (direction === "undo" ? undo : redo)(tableInteractionView);
      syncTableInteractionFocus(tableInteractionView, createLiveActiveBlockState(tableInteractionView.state), { force: true });
    },
    selectCell(position, options) {
      if (!tableInteractionView) {
        return;
      }

      // Native focus/mousedown run before the browser establishes its final caret.
      // Their interim source selection must not reveal the whole replacement table.
      if (!selectTablePosition(tableInteractionView, position, options?.restoreDomFocus !== false)) {
        return;
      }

      if (options?.restoreDomFocus !== false) {
        syncTableInteractionFocus(
          tableInteractionView,
          createLiveActiveBlockState(tableInteractionView.state),
          { force: true }
        );
      } else {
        focusTableCellEditor(tableInteractionView, position, {
          restoreSelection: false,
          revealIntent: "preserve"
        });
      }
    },
    updateCell(position, text, inputType) {
      if (!tableInteractionView || tableInteractionView.state.readOnly) {
        return;
      }
      if (readCompositionState(tableInteractionView.state).active) {
        const session = semanticCommands.adapter.readSession(tableInteractionView.state);
        if (session !== null) pendingTableComposition = { position, text,
          source: tableInteractionView.state.doc.toString(), generation: session.generation };
        return;
      }

      if (
        runTableUpdateCell(
          tableInteractionView,
          createLiveActiveBlockState(tableInteractionView.state),
          position,
          text,
          inputType
        )
      ) {
        focusTableCellEditor(tableInteractionView, position);
      }
    },
    pasteCells(position, values) {
      if (!tableInteractionView || tableInteractionView.state.readOnly || readCompositionState(tableInteractionView.state).active) return false;
      if (!selectTablePosition(tableInteractionView, position, false)) return false;
      const changed = runTablePasteCells(tableInteractionView, position, values);
      if (changed) syncTableInteractionFocus(tableInteractionView,
        createLiveActiveBlockState(tableInteractionView.state), { force: true });
      return changed;
    },
    moveToNextCell(position) {
      runTableCallbackAction(position, runTableNextCell);
    },
    moveToPreviousCell(position) {
      runTableCallbackAction(position, runTablePreviousCell);
    },
    moveUp(position) {
      runTableCallbackAction(position, runTableMoveUp);
    },
    moveDown(position) {
      runTableCallbackAction(position, runTableMoveDown);
    },
    moveLeft(position) {
      runTableCallbackAction(position, runTableMoveLeft);
    },
    moveRight(position) {
      runTableCallbackAction(position, runTableMoveRight);
    },
    moveDownOrExit(position) {
      runTableCallbackAction(position, runTableMoveDownOrExit);
    },
    insertRowBelow(position) {
      runTableCallbackAction(position, runTableInsertRowBelow);
    }
  };

  const notifyActiveBlockChange = (nextState: ActiveBlockState, force = false) => {
    const didChange =
      force ||
      runtime.activeBlockState.selection.anchor !== nextState.selection.anchor ||
      runtime.activeBlockState.selection.head !== nextState.selection.head ||
      runtime.activeBlockState.activeRootNodeId !== nextState.activeRootNodeId ||
      runtime.activeBlockState.snapshot.tree !== nextState.snapshot.tree ||
      runtime.activeBlockState.tableCursor?.mode !== nextState.tableCursor?.mode ||
      runtime.activeBlockState.tableCursor?.tableStartOffset !== nextState.tableCursor?.tableStartOffset ||
      runtime.activeBlockState.tableCursor?.row !== nextState.tableCursor?.row ||
      runtime.activeBlockState.tableCursor?.column !== nextState.tableCursor?.column;

    runtime.activeBlockState = nextState;

    if (didChange) {
      options.onActiveBlockChange?.(nextState);
    }
  };

  const createDecoratedDerivedState = (
    editorDerivedState: EditorDerivedState,
    state: EditorState,
    view?: EditorView
  ) => {
    const viewMode = getMarkdownEditorViewMode(state);
    const inactiveBlockDecorationsState = deriveInactiveBlockDecorationsState({
      snapshot: createEditorDerivedSnapshotFromCache(readEditorStructureCache(state)),
      selection: editorDerivedState.selection,
      hasEditorFocus: runtime.hasEditorFocus,
      editorDerivedState,
      resolveImagePreviewUrl: options.resolveImagePreviewUrl,
      tableWidgetCallbacks,
      readTableWidgetHeight: view ? (block, source, renderOptions) =>
        readTableWidgetHeightEstimate(view, block, source, renderOptions) : undefined,
      headingMarkerPresentation: readHeadingPresentation(state),
      viewMode
    });

    options.onBlockDecorationsBuilt?.();

    return {
      ...inactiveBlockDecorationsState,
      editorDerivedState
    };
  };

  const createDerivedState = (state: EditorState) =>
    createDecoratedDerivedState(createLiveEditorDerivedState(state), state);

  const blockDecorationsField = StateField.define<DecorationSet>({
    create(state) {
      const { activeBlockState, decorationSet, editorDerivedState, signature } = createDerivedState(state);

      runtime.activeBlockState = activeBlockState;
      runtime.editorDerivedState = editorDerivedState;
      runtime.blockDecorationSignature = signature;

      return decorationSet;
    },
    update(decorations, transaction) {
      let nextDecorations = decorations.map(transaction.changes);

      for (const effect of transaction.effects) {
        if (effect.is(setBlockDecorationsEffect)) {
          nextDecorations = effect.value;
        }
      }

      return nextDecorations;
    },
    provide: (field) => EditorView.decorations.from(field)
  });
  const moveIntoSourceMarker = (view: EditorView, direction: -1 | 1, extend = false): boolean => {
    if (getMarkdownEditorViewMode(view.state) === "source" || readCompositionState(view.state).active ||
      readHeadingPresentation(view.state).mode !== "editing") return false;
    const selection = view.state.selection.main;
    if (!selection.empty && !extend) return false;
    const range = progressiveMarkerAt(readStateSnapshot(view.state), selection.head, true, direction);
    if (range === null || selection.head < range.from || selection.head > range.to ||
      (direction > 0 && selection.head === range.to) || (direction < 0 && selection.head === range.from)) return false;
    const line = view.state.doc.lineAt(selection.head);
    const head = line.from + findClusterBreak(line.text, selection.head - line.from, direction > 0);
    if (head === selection.head) return false;
    view.dispatch({ selection: { anchor: extend ? selection.anchor : head, head }, userEvent: "select.source-marker", scrollIntoView: true });
    return true;
  };
  const revealSourceForBackspace = (view: EditorView): boolean => {
    if (view.state.readOnly || getMarkdownEditorViewMode(view.state) === "source" || readCompositionState(view.state).active) return false;
    const selection = view.state.selection.main;
    // List content-start Backspace retains its existing semantic detach/delete.
    const range = progressiveMarkerAt(readStateSnapshot(view.state), selection.head, false);
    const presentation = readHeadingPresentation(view.state);
    const inlineElement = inlineElementAt(readStateSnapshot(view.state), selection.head);
    if (inlineElement !== null && inlineElementIsVisible(inlineElement, selection, true, presentation)) return false;
    if (!selection.empty || range === null ||
      (presentation.mode === "editing" ? selection.head !== range.to : selection.head < range.from || selection.head > range.to) ||
      headingMarkerIsVisible(range, selection, true, presentation)) return false;
    view.dispatch({ effects: [setHeadingPresentationEffect.of("editing"), revealHeadingMarkerEffect.of(range)],
      annotations: Transaction.addToHistory.of(false) });
    options.onUserEditIntent?.();
    return true;
  };

  const whitespaceInputHandler = EditorView.inputHandler.of((view, from, to, text) => {
    if (from !== to || text.trim().length > 0 || /[\r\n]/u.test(text)) {
      return false;
    }

    const line = view.state.doc.lineAt(from);

    if (from < line.from || from > line.to || line.text.trim().length > 0) {
      return false;
    }

    const anchor = from + text.length;

    view.dispatch({
      changes: { from, to, insert: text },
      selection: { anchor, head: anchor },
      userEvent: "input.type"
    });

    return true;
  });

  const applyBlockDecorations = (
    view: EditorView,
    decorationSet: DecorationSet,
    signature: string,
    force = false,
    effects: readonly StateEffect<unknown>[] = []
  ) => {
    if (!force && signature === runtime.blockDecorationSignature) {
      return;
    }

    runtime.blockDecorationSignature = signature;
    view.dispatch({
      effects: [...effects, setBlockDecorationsEffect.of(decorationSet)]
    });
  };

  const recomputeDerivedState = (
    view: EditorView,
    state: EditorState,
    recomputeOptions: boolean | { force?: boolean; reuseMappedDecorations?: boolean } = false,
    effects: readonly StateEffect<unknown>[] = []
  ) => {
    const force = typeof recomputeOptions === "boolean" ? recomputeOptions : recomputeOptions.force === true;
    const reuseMappedDecorations =
      typeof recomputeOptions === "object" && recomputeOptions.reuseMappedDecorations === true;
    const editorDerivedState = createLiveEditorDerivedState(state);

    if (!force && reuseMappedDecorations && runtime.editorDerivedState.source === editorDerivedState.source) {
      const scopedDecorations = createSelectionScopedBlockDecorations({
        snapshot: createEditorDerivedSnapshotFromCache(readEditorStructureCache(state)),
        baseDecorationSet: state.field(blockDecorationsField),
        previousActiveBlockState: runtime.editorDerivedState.activeBlockState,
        previousActiveLine: runtime.editorDerivedState.activeLine,
        activeBlockState: editorDerivedState.activeBlockState,
        activeLine: editorDerivedState.activeLine,
        editingDocument: editorDerivedState.editingDocument,
        hasEditorFocus: runtime.hasEditorFocus,
        source: editorDerivedState.source,
        referenceDefinitions: editorDerivedState.referenceDefinitions,
        resolveImagePreviewUrl: options.resolveImagePreviewUrl,
        tableWidgetCallbacks,
        readTableWidgetHeight: (block, source, renderOptions) =>
          readTableWidgetHeightEstimate(view, block, source, renderOptions),
        headingMarkerPresentation: readHeadingPresentation(state),
        viewMode: getMarkdownEditorViewMode(state)
      });

      runtime.editorDerivedState = editorDerivedState;
      notifyActiveBlockChange(editorDerivedState.activeBlockState);
      if (scopedDecorations.didUpdateDecorations) {
        applyBlockDecorations(
          view,
          scopedDecorations.decorationSet,
          scopedDecorations.signature,
          true
        );
      } else {
        runtime.blockDecorationSignature = scopedDecorations.signature;
      }
      syncTableInteractionFocus(view, editorDerivedState.activeBlockState);
      return;
    }

    const { activeBlockState, decorationSet, signature } = createDecoratedDerivedState(
      editorDerivedState,
      state,
      view
    );

    const sourceChanged = runtime.editorDerivedState.source !== editorDerivedState.source;
    runtime.editorDerivedState = editorDerivedState;
    notifyActiveBlockChange(activeBlockState, force);
    applyBlockDecorations(view, decorationSet, signature, force || sourceChanged, effects);
    syncTableInteractionFocus(view, activeBlockState);
  };

  const syncBlurDecorations = (view: EditorView, isAlive: () => boolean) => {
    queueMicrotask(() => {
      if (!isAlive()) return;
      const nextHasEditorFocus = view.hasFocus;

      if (runtime.hasEditorFocus === nextHasEditorFocus) {
        return;
      }

      runtime.hasEditorFocus = nextHasEditorFocus;
      recomputeDerivedState(view, view.state, true);
    });
  };

  const openHref = (href: string | null | undefined): boolean => {
    if (!canOpenExternalLink || !href) {
      return false;
    }

    options.onOpenLink?.(href);
    return true;
  };

  const openLinkAtSelection = (view: EditorView): boolean => {
    const link = findLinkAtOffset(
      readStateSnapshot(view.state),
      view.state.selection.main.head
    );

    return openHref(link?.href);
  };

  const resolveInactiveLinkTarget = (event: MouseEvent): HTMLElement | null => {
    const targetElement = event.target instanceof Element ? event.target : null;

    if (!targetElement || event.button !== 0 || (!event.ctrlKey && !event.metaKey)) {
      return null;
    }

    const linkElement = targetElement.closest<HTMLElement>(INACTIVE_INLINE_LINK_SELECTOR);

    return linkElement instanceof HTMLElement ? linkElement : null;
  };

  const resolveInactiveFootnoteReferenceTarget = (event: MouseEvent): HTMLElement | null => {
    const targetElement = event.target instanceof Element ? event.target : null;

    if (!targetElement || event.button !== 0 || (!event.ctrlKey && !event.metaKey)) {
      return null;
    }

    const referenceElement = targetElement.closest<HTMLElement>(INACTIVE_INLINE_FOOTNOTE_REFERENCE_SELECTOR);

    return referenceElement instanceof HTMLElement ? referenceElement : null;
  };

  const jumpToFootnoteDefinition = (view: EditorView, identifier: string | null | undefined): boolean => {
    if (!identifier) {
      return false;
    }

    const footnoteDefinition = readEditorStructureCache(view.state).tree.footnoteDefinitions.get(identifier);

    if (!footnoteDefinition) {
      return false;
    }

    const anchor = footnoteDefinition.contentStartOffset;

    view.dispatch({
      selection: {
        anchor,
        head: anchor
      },
      effects: EditorView.scrollIntoView(anchor, {
        y: "center",
        yMargin: 24
      })
    });
    view.focus();
    return true;
  };

  const lifecyclePlugin = ViewPlugin.fromClass(class {
    view: EditorView;
    destroyed = false;
    compositionFinishTimer: ReturnType<typeof setTimeout> | null = null;
    compositionBaseSource: string | null = null;
    compositionGeneration: number | null = null;
    stopBlockPointerDragSelection: (() => void) | null = null;
    unsubscribeCodeHighlightParserLoaded: () => void;

    constructor(view: EditorView) {
      this.view = view;
      tableInteractionView = view;
      // The adapter owns one document structure cache per view; the semantic session starts with
      // the view that hosts it.
      semanticCommands?.bindSession(view);
      this.unsubscribeCodeHighlightParserLoaded = subscribeCodeHighlightParserLoaded(() => {
        this.view.dispatch({
          effects: forceRefreshMarkdownDecorationsEffect.of(null)
        });
      });
      view.dom.addEventListener("compositionstart", this.handleCompositionStart);
      view.dom.addEventListener("compositionupdate", this.handleCompositionStart);
      view.dom.addEventListener("compositionend", this.handleCompositionEnd);
      view.dom.addEventListener("focusin", this.handleFocusIn);
      view.dom.addEventListener("focusout", this.handleFocusOut);
      view.dom.addEventListener("mousedown", this.handleMouseDown, true);

      options.onActiveBlockChange?.(runtime.activeBlockState);

      if (!view.hasFocus) {
        return;
      }

      runtime.hasEditorFocus = true;
      // setState constructs plugins while CodeMirror is still updating. Refresh
      // focused decorations only after that update, and never for a replaced
      // plugin whose DOM listeners and semantic session have been released.
      queueMicrotask(() => {
        if (!this.destroyed && view.hasFocus) {
          recomputeDerivedState(view, view.state, true);
        }
      });
    }

    handleCompositionStart = () => {
      if (this.compositionFinishTimer !== null) {
        clearTimeout(this.compositionFinishTimer);
        this.compositionFinishTimer = null;
      }
      if (!readCompositionState(this.view.state).active) {
        this.compositionBaseSource = this.view.state.doc.toString();
        this.compositionGeneration = semanticCommands.adapter.readSession(this.view.state)?.generation ?? null;
        pendingTableComposition = null;
        this.view.dispatch({ effects: semanticCommands.adapter.startComposition(this.view.state) });
      }
    };

    update(update: ViewUpdate) {
      if (update.transactions.some((transaction) => readCompositionState(transaction.startState).active &&
          !readCompositionState(transaction.state).active &&
          !transaction.effects.some((effect) => effect.is(finishCompositionEffect)))) {
        if (this.compositionFinishTimer !== null) clearTimeout(this.compositionFinishTimer);
        this.compositionFinishTimer = null;
        this.compositionBaseSource = null;
        this.compositionGeneration = null;
        pendingTableComposition = null;
      }
    }

    handleCompositionEnd = () => {
      // Browsers may deliver the final native input after compositionend. Keep
      // provisional text protected through that event turn, then finalize once.
      if (this.compositionFinishTimer !== null) clearTimeout(this.compositionFinishTimer);
      this.compositionFinishTimer = setTimeout(this.finishComposition, 0);
    };

    finishComposition = () => {
      this.compositionFinishTimer = null;
      const completion = semanticCommands.adapter.finishComposition(this.view.state);
      const originalState = this.view.state;
      const generation = semanticCommands.adapter.readSession(originalState)?.generation ?? null;
      const pendingTable = pendingTableComposition;
      pendingTableComposition = null;
      const before = generation === this.compositionGeneration ? this.compositionBaseSource : null;
      this.compositionBaseSource = null;
      this.compositionGeneration = null;
      let finalState = originalState;
      let changes = originalState.changes([]);
      let appliedTable = false;
      if (pendingTable !== null && pendingTable.generation === generation && pendingTable.source === originalState.doc.toString()) {
        const context = semanticCommands.adapter.readSemanticContext(originalState);
        const offset = pendingTable.position.tableStartOffset;
        const tableContext = offset === undefined ? context : reselectEditorSemanticContext(context, { anchor: offset, head: offset });
        const plan = planTableUpdateCell(tableContext, pendingTable.position, pendingTable.text);
        if (plan !== null) {
          const candidate = originalState.update({ changes: plan.edits, selection: plan.selection, filter: false });
          finalState = candidate.state;
          changes = candidate.changes;
          appliedTable = true;
        }
      }
      const source = finalState.doc.toString();
      let normalization = null;
      if (before !== null && before !== source) {
        let from = 0;
        while (from < before.length && from < source.length && before[from] === source[from]) from += 1;
        let oldEnd = before.length;
        let to = source.length;
        while (oldEnd > from && to > from && before[oldEnd - 1] === source[to - 1]) { oldEnd -= 1; to -= 1; }
        normalization = planNormalizeOrderedListScopes(semanticCommands.adapter.readSemanticContext(finalState), {
          changedRanges: [{ from, to }]
        });
      }
      if (normalization !== null) {
        const candidate = finalState.update({ changes: normalization.edits, selection: normalization.selection, filter: false });
        changes = changes.compose(candidate.changes);
        finalState = candidate.state;
      }
      // Finish and normalization share one transaction so canonical geometry
      // rebuilds once from final text; the host retains normal frame ownership.
      this.view.dispatch({
        effects: completion.effects,
        ...(changes.empty ? {} : { changes, selection: finalState.selection,
          annotations: [orderedListNormalizationAnnotation.of(true),
            ...(appliedTable && pendingTable !== null ? [tableCellInput.of({ ...pendingTable.position,
              userEvent: tableInputUserEvent("insertCompositionText") })] : [])],
          userEvent: appliedTable ? tableInputUserEvent("insertCompositionText") : "input.normalize" }),
        filter: false
      });

      if (!runtime.hasPendingDerivedStateFlush) {
        return;
      }

      runtime.hasPendingDerivedStateFlush = false;
      recomputeDerivedState(this.view, this.view.state, true);
      if (appliedTable && pendingTable !== null) focusTableCellEditor(this.view, pendingTable.position);
    };

    handleFocusIn = (event: FocusEvent) => {
      if (runtime.hasEditorFocus) {
        return;
      }

      runtime.hasEditorFocus = true;
      if (isTableCellEditor(event.target instanceof Element ? event.target : null)) {
        // A widget owns its editable subtree. Switch it out of preview before
        // its native caret is placed, not in a later Markdown host update.
        recomputeDerivedState(this.view, this.view.state, true);
        return;
      }
      // CodeMirror's own DOM selection update can focus the editing host.
      // Pointer handling needs the focus flag immediately, but publishing
      // decorations must wait until that update can no longer be reentered.
      queueMicrotask(() => {
        if (!this.destroyed && runtime.hasEditorFocus) {
          recomputeDerivedState(this.view, this.view.state);
        }
      });
    };

    handleFocusOut = (event: FocusEvent) => {
      const nextTarget = event.relatedTarget;

      if (nextTarget instanceof Node && this.view.dom.contains(nextTarget)) {
        return;
      }

      syncBlurDecorations(this.view, () => !this.destroyed);
      options.onBlur?.();
    };

    resolvePointerSelectionHead = (event: MouseEvent): number | null => {
      const interactionAnchor = getMarkdownEditorViewMode(this.view.state) === "source"
        ? null
        : resolveBlockPointerSelectionAnchor(this.view, runtime.activeBlockState, event);

      if (interactionAnchor !== null) {
        return interactionAnchor;
      }

      const positionAtCoords = this.view.posAtCoords({
        x: event.clientX,
        y: event.clientY
      });

      return typeof positionAtCoords === "number" ? positionAtCoords : null;
    };

    startBlockPointerDragSelection = (event: MouseEvent, anchor: number) => {
      this.stopBlockPointerDragSelection?.();

      const ownerDocument = this.view.dom.ownerDocument;
      const originX = event.clientX;
      const originY = event.clientY;
      let hasDragged = false;

      const dispatchSelection = (head: number) => {
        this.view.dispatch({
          selection: {
            anchor,
            head
          }
        });
      };

      const handleMouseMove = (moveEvent: MouseEvent) => {
        const movedDistance = Math.hypot(moveEvent.clientX - originX, moveEvent.clientY - originY);

        if (!hasDragged && movedDistance < blockPointerDragThresholdPx) {
          return;
        }

        hasDragged = true;
        const head = this.resolvePointerSelectionHead(moveEvent);

        if (head !== null) {
          moveEvent.preventDefault();
          dispatchSelection(head);
        }
      };

      const handleMouseUp = (upEvent: MouseEvent) => {
        if (hasDragged) {
          const head = this.resolvePointerSelectionHead(upEvent);

          if (head !== null) {
            upEvent.preventDefault();
            dispatchSelection(head);
          }
        }

        this.stopBlockPointerDragSelection?.();
      };

      this.stopBlockPointerDragSelection = () => {
        ownerDocument.removeEventListener("mousemove", handleMouseMove, true);
        ownerDocument.removeEventListener("mouseup", handleMouseUp, true);
        this.stopBlockPointerDragSelection = null;
      };

      ownerDocument.addEventListener("mousemove", handleMouseMove, true);
      ownerDocument.addEventListener("mouseup", handleMouseUp, true);
    };

    handleMouseDown = (event: MouseEvent) => {
      if (options.scrollbarPointerAxis?.(event, this.view.dom)) {
        return;
      }
      // CodeMirror focuses before it dispatches the pointer selection. Capture
      // what was visible at hit time, before that focus can reveal old selection.
      const entry = { state: this.view.state, hadFocus: runtime.hasEditorFocus,
        mapEdges: event.button === 0 && !event.shiftKey && event.detail <= 1 };
      pointerEntry = entry;
      queueMicrotask(() => { if (pointerEntry === entry) pointerEntry = null; });
      const inactiveLinkTarget = resolveInactiveLinkTarget(event);

      if (inactiveLinkTarget) {
        const href = inactiveLinkTarget.getAttribute(INACTIVE_INLINE_LINK_HREF_ATTRIBUTE);

        if (openHref(href)) {
          event.preventDefault();
          event.stopPropagation();
          return;
        }
      }

      const inactiveFootnoteReferenceTarget = resolveInactiveFootnoteReferenceTarget(event);

      if (inactiveFootnoteReferenceTarget) {
        const identifier = inactiveFootnoteReferenceTarget.getAttribute(
          INACTIVE_INLINE_FOOTNOTE_REFERENCE_IDENTIFIER_ATTRIBUTE
        );

        if (jumpToFootnoteDefinition(this.view, identifier)) {
          event.preventDefault();
          event.stopPropagation();
          return;
        }
      }

      const interactionAnchor = getMarkdownEditorViewMode(this.view.state) === "source"
        ? null
        : resolveBlockPointerSelectionAnchor(this.view, runtime.activeBlockState, event);

      if (interactionAnchor !== null) {
        event.preventDefault();
        if (entry.mapEdges && !event.altKey && !event.ctrlKey && !event.metaKey &&
          hiddenInlinePointerBoundary(runtime.activeBlockState.snapshot, interactionAnchor,
            entry.state.selection.main, entry.hadFocus, readHeadingPresentation(entry.state)) !== null) {
          // Focus can dispatch presentation updates. Complete it before selecting
          // this hidden edge, while pointerEntry retains the pre-focus intent.
          this.view.focus();
        }
        this.view.dispatch({
          selection: {
            anchor: interactionAnchor,
            head: interactionAnchor
          },
          userEvent: "select.pointer"
        });
        this.view.focus();
        this.startBlockPointerDragSelection(event, this.view.state.selection.main.anchor);
        return;
      }

      const activeElement = document.activeElement;
      const eventTarget = event.target instanceof Element ? event.target : null;

      if (!isTableCellEditor(activeElement)) {
        return;
      }

      if (eventTarget?.closest(".cm-table-widget")) {
        return;
      }

      const nextAnchor = resolveFallbackPointerSelectionAnchor(this.view, event.target, event);

      if (nextAnchor === null) {
        event.preventDefault();
        return;
      }

      event.preventDefault();
      this.view.dispatch({
        selection: {
          anchor: nextAnchor,
          head: nextAnchor
        },
        userEvent: "select.pointer"
      });
      this.view.focus();
    };

    destroy() {
      this.destroyed = true;
      clearTableCaretReveal(this.view);
      if (this.compositionFinishTimer !== null) clearTimeout(this.compositionFinishTimer);
      pendingTableComposition = null;
      semanticCommands.releaseSession();
      if (tableInteractionView === this.view) {
        tableInteractionView = null;
      }
      this.view.dom.removeEventListener("compositionstart", this.handleCompositionStart);
      this.view.dom.removeEventListener("compositionupdate", this.handleCompositionStart);
      this.view.dom.removeEventListener("compositionend", this.handleCompositionEnd);
      this.view.dom.removeEventListener("focusin", this.handleFocusIn);
      this.view.dom.removeEventListener("focusout", this.handleFocusOut);
      this.view.dom.removeEventListener("mousedown", this.handleMouseDown, true);
      this.stopBlockPointerDragSelection?.();
      this.unsubscribeCodeHighlightParserLoaded();
    }
  });

  const moveVertically = (view: EditorView, forward: boolean): boolean => {
    if (getMarkdownEditorViewMode(view.state) === "source") return false;

    const selection = view.state.selection.main;
    if (readCompositionState(view.state).active) {
      return semanticCommands.run(view, (context) => planPointerSelection(context, selection.head)) !== "unhandled";
    }
    if (!selection.empty || view.state.selection.ranges.length !== 1) return false;

    const layout = readVerticalLayout(view, selection, forward);
    // 折行中的上下移动交给 CodeMirror；只有离开当前源码行才检查块边界。
    if (layout?.staysInLine) return false;

    const resolveTarget = forward ? resolveArrowDown : resolveArrowUp;
    const characterWidth = view.defaultCharacterWidth;
    const characterGoal = layout === null && selection.goalColumn !== undefined && characterWidth > 0
      ? Math.round(selection.goalColumn / characterWidth) : undefined;
    const target = resolveTarget(view, runtime.activeBlockState, characterGoal);
    if (target === null) {
      // 没有布局时仍可按源码行导航，例如无渲染环境中的编辑器测试。
      if (layout !== null ||
          semanticCommands.run(view, planSemanticArrow(forward ? "down" : "up")) === "unhandled") return false;
    } else {
      const cursor = layout === null
        ? EditorSelection.cursor(target.anchor, 0, undefined,
          target.goalColumn === undefined ? selection.goalColumn : target.goalColumn * characterWidth)
        : structuralCursor(view, selection, target, layout, forward);
      // TransactionSpec 只保留 EditorSelection 的目标列；直接传 SelectionRange 会退化为 anchor/head。
      view.dispatch({ selection: EditorSelection.create([cursor]), scrollIntoView: true, userEvent: "select" });
    }
    syncTableInteractionFocus(view, createLiveActiveBlockState(view.state), { force: true });
    return true;
  };

  return [
    ...(semanticCommands === null ? [] : [semanticCommands.adapter.extension()]),
    createMarkdownEditorViewModeExtension(options.viewMode),
    createHeadingPresentationExtension(options.headingPresentationMode),
    blockDecorationsField,
    createCanonicalSeparatorField(getMarkdownEditorViewMode),
    lifecyclePlugin,
    whitespaceInputHandler,
    createPairedInputExtension(),
    EditorState.transactionFilter.of((transaction) => {
      if (readCompositionState(transaction.startState).active ||
          transaction.isUserEvent("input.type.compose")) return transaction;
      const headingSpace = completeHeadingPrefixOnTyping(transaction, readStateSnapshot);
      if (headingSpace !== null) return [transaction, headingSpace];

      const whitespaceInputSelection = createWhitespaceInputSelectionTransaction(transaction);

      if (whitespaceInputSelection) {
        return whitespaceInputSelection;
      }

      const detachedListBlankLineInsert = createDetachedListBlankLineInsertTransaction(
        transaction,
        readStateSnapshot
      );

      if (detachedListBlankLineInsert) {
        return detachedListBlankLineInsert;
      }

      const shouldNormalizeOrderedLists =
        transaction.docChanged && !transaction.annotation(orderedListNormalizationAnnotation);
      const isSourceMode = getMarkdownEditorViewMode(transaction.startState) === "source";
      const shouldNormalizeHiddenSelection =
        !isSourceMode && shouldNormalizeHiddenMarkerSelection(transaction);
      const shouldNormalizeStructuralNavigation =
        !isSourceMode && shouldNormalizeStructuralNavigationSelection(transaction);

      if (!shouldNormalizeOrderedLists && !shouldNormalizeHiddenSelection && !shouldNormalizeStructuralNavigation) {
        return transaction;
      }

      let effectiveState = transaction.state;
      let effectiveAnchor = transaction.newSelection.main.anchor;
      let effectiveHead = transaction.newSelection.main.head;
      const followUpTransactions: TransactionSpec[] = [];

      if (shouldNormalizeOrderedLists) {
        const normalization = planNormalizeOrderedListScopes(semanticCommands.adapter.readSemanticContext(transaction.state), {
          changedRanges: readTransactionChangedRanges(transaction)
        });

        if (normalization) {
          const normalized = transaction.state.update({ changes: normalization.edits, filter: false });
          effectiveState = normalized.state;
          effectiveAnchor = normalization.selection.anchor;
          effectiveHead = normalization.selection.head;
          followUpTransactions.push({
            changes: normalization.edits,
            selection: {
              anchor: effectiveAnchor,
              head: effectiveHead
            },
            annotations: orderedListNormalizationAnnotation.of(true),
            sequential: true
          });
        }
      }

      if (
        (shouldNormalizeHiddenSelection || shouldNormalizeStructuralNavigation) &&
        effectiveAnchor === effectiveHead &&
        transaction.annotation(Transaction.userEvent) !== "delete.list-marker"
      ) {
        const snapshot = createEditorDerivedSnapshotFromCache(readEditorStructureCache(effectiveState));
        const previousAnchor = transaction.startState.selection.main.anchor;
        const anchorDelta = effectiveAnchor - previousAnchor;
        const userEvent = transaction.annotation(Transaction.userEvent);
        // Only use direction-aware normalization for single-step keyboard navigation
        // (e.g. arrow keys). Programmatic jumps and mouse clicks use direction=0 so
        // hidden close markers still snap to their left edge as expected.
        const navigationDirection =
          userEvent === "select" && Math.abs(anchorDelta) <= 2
            ? Math.sign(anchorDelta)
            : 0;
        let nextAnchor = effectiveAnchor;
        const shouldPreserveListExitBlankSelection = userEvent === "input.list-exit";

        if (shouldNormalizeStructuralNavigation && !shouldPreserveListExitBlankSelection) {
          nextAnchor =
            normalizeStructuralBlankSelectionAnchor(
              snapshot,
              nextAnchor,
              navigationDirection
            ) ?? nextAnchor;
        }

        const pointerStart = userEvent === "select.pointer" ? pointerEntry : null;
        if (userEvent === "select.pointer") pointerEntry = null;
        const pointerState = pointerStart?.state.doc.eq(transaction.startState.doc)
          ? pointerStart.state : transaction.startState;
        const pointerBoundary = userEvent === "select.pointer" && !transaction.docChanged &&
          pointerStart?.mapEdges !== false && transaction.newSelection.ranges.length === 1
          ? hiddenInlinePointerBoundary(snapshot, nextAnchor, pointerState.selection.main,
            pointerStart?.hadFocus ?? runtime.hasEditorFocus, readHeadingPresentation(pointerState)) : null;
        if (pointerBoundary !== null) nextAnchor = pointerBoundary;
        const headingMarker = progressiveMarkerAt(snapshot, nextAnchor);
        const headingPrefix = headingMarkerAt(snapshot, nextAnchor);
        const inlineElement = inlineElementAt(snapshot, nextAnchor);
        const isEditingInlineSource = pointerBoundary !== null ||
          (inlineElement !== null &&
          (userEvent === "select.pointer" || userEvent === "select" || userEvent === "select.source-marker" ||
            transaction.isUserEvent("undo") || transaction.isUserEvent("redo")) &&
          (inlineElementIsVisible(inlineElement, transaction.startState.selection.main, runtime.hasEditorFocus,
            readHeadingPresentation(transaction.startState)) ||
            transaction.isUserEvent("undo") || transaction.isUserEvent("redo") ||
            (readHeadingPresentation(effectiveState).mode === "editing" &&
              (nextAnchor === inlineElement.from || nextAnchor === inlineElement.to))));
        const isEditingSourceMarker = readHeadingPresentation(effectiveState).mode === "editing" &&
          headingMarker !== null && nextAnchor >= headingMarker.from && nextAnchor < headingMarker.to &&
          (userEvent === "select.source-marker" ||
            (headingPrefix !== null && nextAnchor >= headingPrefix.from && nextAnchor < headingPrefix.to) ||
            (userEvent === "select.pointer" &&
              headingMarkerIsVisible(headingMarker, transaction.startState.selection.main, runtime.hasEditorFocus,
                readHeadingPresentation(transaction.startState))));
        if (shouldNormalizeHiddenSelection && !isEditingSourceMarker && !isEditingInlineSource) {
          nextAnchor =
            normalizeHiddenSelectionAnchor(
              snapshot,
              nextAnchor,
              navigationDirection
            ) ?? nextAnchor;
        }

        if (nextAnchor !== effectiveAnchor) {
          followUpTransactions.push({
            // 落点避开隐藏标记后，下一次上下键仍使用原来的横坐标。
            selection: EditorSelection.create([EditorSelection.cursor(nextAnchor, 0, undefined, transaction.docChanged
              ? undefined : transaction.newSelection.main.goalColumn)]),
            annotations: [
              hiddenMarkerSelectionNormalizationAnnotation.of(true),
              structuralNavigationSelectionNormalizationAnnotation.of(true)
            ],
            sequential: true
          });
        }
      }

      if (followUpTransactions.length === 0) {
        return transaction;
      }

      const userEvent = transaction.annotation(Transaction.userEvent);
      const addToHistory = transaction.annotation(Transaction.addToHistory);

      return [
        {
          changes: transaction.changes,
          selection: transaction.selection ?? undefined,
          effects: transaction.effects,
          annotations: addToHistory === undefined ? undefined : Transaction.addToHistory.of(addToHistory),
          userEvent,
          scrollIntoView: transaction.scrollIntoView
        },
        ...followUpTransactions
      ];
    }),
    history(),
    tableHistory,
    keymap.of([
      {
        key: "Mod-Enter",
        run: (view) => openLinkAtSelection(view)
      },
      { key: "ArrowLeft", run: (view) => moveIntoSourceMarker(view, -1), shift: (view) => moveIntoSourceMarker(view, -1, true) },
      { key: "ArrowRight", run: (view) => moveIntoSourceMarker(view, 1), shift: (view) => moveIntoSourceMarker(view, 1, true) },
      { key: "ArrowUp", run: (view) => moveVertically(view, false) },
      { key: "ArrowDown", run: (view) => moveVertically(view, true) },
      {
        key: "Backspace",
        run: (view) => revealSourceForBackspace(view) || semanticCommands.run(view, planSemanticBackspace) !== "unhandled"
      },
      {
        key: "Delete",
        run: (view) => semanticCommands.run(view, planSemanticDelete) !== "unhandled"
      },
      {
        key: "Shift-Enter",
        run: (view) => runMarkdownHardBreak(view)
      },
      {
        key: "Enter",
        run: (view) => semanticCommands.run(view, planSemanticEnter) !== "unhandled"
      },
      {
        key: "Tab",
        run: (view) => semanticCommands.run(view, planSemanticTab) !== "unhandled"
      },
      {
        key: "Shift-Tab",
        run: (view) => semanticCommands.run(view, planSemanticShiftTab) !== "unhandled"
      },
      {
        key: "Alt-ArrowUp",
        run: (view) => runListMoveLineUp(view, runtime.activeBlockState)
      },
      {
        key: "Alt-ArrowDown",
        run: (view) => runListMoveLineDown(view, runtime.activeBlockState)
      },
      ...groupedShortcutKeymaps.defaultText,
      ...groupedShortcutKeymaps.tableEditing,
      // The application menu advertises Ctrl+Shift+Z on Windows; CodeMirror's
      // default history keymap only binds that chord on macOS/Linux.
      { key: "Ctrl-Shift-z", run: redo, preventDefault: true },
      ...historyKeymap,
      ...defaultKeymap
    ]),
    EditorView.scrollHandler.of((view, range) =>
      getMarkdownEditorViewMode(view.state) !== "source" && !readCompositionState(view.state).active &&
      revealTableCaret(view, range)),
    EditorView.lineWrapping,
    EditorView.contentAttributes.of({
      "aria-label": "Markdown editor",
      spellcheck: "false"
    }),
    EditorView.updateListener.of((update) => {
      const shouldForceRefresh = update.transactions.some((transaction) =>
        transaction.effects.some((effect) => effect.is(forceRefreshMarkdownDecorationsEffect))
      );
      const didChangeViewMode = update.transactions.some((transaction) =>
        transaction.effects.some((effect) => (effect.is(setMarkdownEditorViewModeEffect) || effect.is(setHeadingPresentationEffect) || effect.is(revealHeadingMarkerEffect)))
      );
      const shouldRefreshDecorations = shouldForceRefresh || didChangeViewMode;

      if (update.docChanged) {
        options.onContentChange(update.state.doc.toString());
      }

      if (!update.docChanged && !update.selectionSet && !shouldRefreshDecorations) {
        return;
      }

      if (readCompositionState(update.state).active || update.transactions.some((transaction) =>
          transaction.effects.some((effect) => effect.is(finishCompositionEffect)))) {
        runtime.hasPendingDerivedStateFlush = true;
        return;
      }

      const whitespaceInputSelectionAnchor = resolveWhitespaceInputSelectionAnchor(
        update.transactions,
        update.state.selection.main
      );

      if (whitespaceInputSelectionAnchor !== null) {
        update.view.dispatch({
          selection: {
            anchor: whitespaceInputSelectionAnchor,
            head: whitespaceInputSelectionAnchor
          }
        });
        return;
      }

      if (shouldRefreshDecorations) {
        recomputeDerivedState(update.view, update.state, true);
        return;
      }

      recomputeDerivedState(update.view, update.state, {
        reuseMappedDecorations: !update.docChanged && update.selectionSet
      });
      if (getMarkdownEditorViewMode(update.state) !== "source" &&
          update.transactions.some(transaction => transaction.isUserEvent("undo") || transaction.isUserEvent("redo"))) {
        syncTableInteractionFocus(update.view, createLiveActiveBlockState(update.view.state), { force: true });
      }
    })
  ];
}

function isTypingOrCompositionInputTransaction(transaction: Transaction): boolean {
  const userEvent = transaction.annotation(Transaction.userEvent);

  if (!transaction.docChanged || !userEvent?.startsWith("input.type")) {
    return false;
  }

  const insertion = readSinglePlainTextInsertion(transaction);

  return insertion !== null && insertion.text.length > 0 && !/[\r\n]/u.test(insertion.text);
}

function shouldNormalizeHiddenMarkerSelection(transaction: Transaction): boolean {
  return (
    (transaction.docChanged || transaction.selection !== undefined) &&
    !transaction.annotation(hiddenMarkerSelectionNormalizationAnnotation) &&
    !transaction.annotation(pairedInputSelection) &&
    !isTypingOrCompositionInputTransaction(transaction)
  );
}

function shouldNormalizeStructuralNavigationSelection(transaction: Transaction): boolean {
  return (
    !transaction.docChanged &&
    !transaction.annotation(pairedInputSelection) &&
    transaction.selection !== undefined &&
    !transaction.annotation(structuralNavigationSelectionNormalizationAnnotation)
  );
}
function readTransactionChangedRanges(
  transaction: Transaction
): Array<{ from: number; to: number }> {
  const ranges: Array<{ from: number; to: number }> = [];

  transaction.changes.iterChanges((_fromA, _toA, fromB, toB) => {
    ranges.push({ from: fromB, to: toB });
  });

  return ranges;
}

function resolveWhitespaceInputSelectionAnchor(
  transactions: readonly Transaction[],
  currentSelection: ActiveBlockSelection
): number | null {
  for (const transaction of transactions) {
    if (!transaction.docChanged || !transaction.startState.selection.main.empty) {
      continue;
    }

    const insertion = readSinglePlainTextInsertion(transaction);

    if (!insertion || insertion.text.trim().length > 0 || /[\r\n]/u.test(insertion.text)) {
      continue;
    }

    const selection = transaction.startState.selection.main;
    const line = transaction.startState.doc.lineAt(selection.from);

    if (
      insertion.from !== selection.from ||
      selection.from < line.from ||
      selection.from > line.to ||
      line.text.trim().length > 0 ||
      currentSelection.anchor !== insertion.from ||
      currentSelection.head !== insertion.from
    ) {
      continue;
    }

    return insertion.from + insertion.text.length;
  }

  return null;
}

function completeHeadingPrefixOnTyping(
  transaction: Transaction,
  readStateSnapshot: (state: EditorState) => EditorDerivedSnapshot
): TransactionSpec | null {
  const state = transaction.startState;
  const selection = state.selection;
  if (!transaction.docChanged || transaction.annotation(Transaction.userEvent) !== "input.type" ||
      state.readOnly || getMarkdownEditorViewMode(state) === "source" ||
      selection.ranges.length !== 1 || !selection.main.empty) return null;

  const offset = selection.main.head;
  const line = state.doc.lineAt(offset);
  if (offset !== line.to || !line.text.endsWith("#")) return null;

  const insertion = readSinglePlainTextInsertion(transaction);
  if (insertion?.from !== offset || !/^[^#\s][^\r\n]*$/u.test(insertion.text)) return null;

  // Trust the parser's bare ATX marker, not hash characters in code or plain text.
  const marker = headingMarkerAt(readStateSnapshot(state), offset);
  if (marker?.to !== offset || !/^#{1,6}$/u.test(state.sliceDoc(marker.from, marker.to))) return null;

  // Keep this in the original type transaction so the separator and text undo together.
  return { changes: { from: offset, insert: " " }, sequential: true };
}

function createDetachedListBlankLineInsertTransaction(
  transaction: Transaction,
  readStateSnapshot: (state: EditorState) => EditorDerivedSnapshot
): TransactionSpec | null {
  if (!transaction.docChanged || !transaction.startState.selection.main.empty) {
    return null;
  }

  const insertion = readSinglePlainTextInsertion(transaction);

  if (!insertion || insertion.text.trim().length === 0 || /[\r\n]/u.test(insertion.text)) {
    return null;
  }

  const source = transaction.startState.doc.toString();
  const selection = transaction.startState.selection.main;
  const line = transaction.startState.doc.lineAt(selection.from);

  if (
    insertion.from !== selection.from ||
    selection.from < line.from ||
    selection.from > line.to ||
    !/^[ \t]+$/u.test(line.text)
  ) {
    return null;
  }

  if (!isWhitespaceLineAfterList(readStateSnapshot(transaction.startState), source, line.from)) {
    return null;
  }

  const anchor = line.from + insertion.text.length;
  const addToHistory = transaction.annotation(Transaction.addToHistory);

  return {
    changes: {
      from: line.from,
      to: line.to,
      insert: insertion.text
    },
    selection: {
      anchor,
      head: anchor
    },
    annotations: addToHistory === undefined ? undefined : Transaction.addToHistory.of(addToHistory),
    userEvent: transaction.annotation(Transaction.userEvent),
    scrollIntoView: transaction.scrollIntoView
  };
}

function createWhitespaceInputSelectionTransaction(transaction: Transaction): TransactionSpec | null {
  if (!transaction.docChanged || !transaction.startState.selection.main.empty) {
    return null;
  }

  const insertion = readSinglePlainTextInsertion(transaction);

  if (!insertion || insertion.text.trim().length > 0 || /[\r\n]/u.test(insertion.text)) {
    return null;
  }

  const selection = transaction.startState.selection.main;
  const line = transaction.startState.doc.lineAt(selection.from);

  if (
    insertion.from !== selection.from ||
    selection.from < line.from ||
    selection.from > line.to ||
    line.text.trim().length > 0
  ) {
    return null;
  }

  const anchor = insertion.from + insertion.text.length;
  const addToHistory = transaction.annotation(Transaction.addToHistory);

  return {
    changes: transaction.changes,
    selection: {
      anchor,
      head: anchor
    },
    effects: transaction.effects,
    annotations: addToHistory === undefined ? undefined : Transaction.addToHistory.of(addToHistory),
    userEvent: transaction.annotation(Transaction.userEvent),
    scrollIntoView: transaction.scrollIntoView
  };
}

function readSinglePlainTextInsertion(transaction: Transaction): { from: number; text: string } | null {
  let insertion: { from: number; text: string } | null = null;
  let count = 0;

  transaction.changes.iterChanges((fromA, toA, _fromB, _toB, inserted) => {
    count += 1;

    if (fromA !== toA) {
      return;
    }

    insertion = {
      from: fromA,
      text: inserted.toString()
    };
  });

  return count === 1 ? insertion : null;
}

// A detached-list blank line is a whitespace-only line whose preceding root-level block is a list
// with nothing but whitespace between that list and this line.
function isWhitespaceLineAfterList(
  snapshot: EditorDerivedSnapshot,
  source: string,
  lineStart: number
): boolean {
  let previousBlock: MarkdownNode | null = null;

  for (const node of childrenOf(snapshot.tree.root)) {
    if (node.source.startOffset > lineStart) {
      break;
    }

    if (node.source.endOffset <= lineStart) {
      previousBlock = node;
    }
  }

  if (previousBlock?.kind !== "list") {
    return false;
  }

  const gap = source.slice(previousBlock.source.endOffset, lineStart);

  return /^[\r\n \t]*$/u.test(gap);
}

function findLinkAtOffset(snapshot: EditorDerivedSnapshot, offset: number): InlineLink | null {
  const node = snapshot.nodeAt(offset);

  return node !== null && isMarkdownLeafNode(node) ? findLinkInInline(node.inline, offset) : null;
}

function findLinkInInline(inline: InlineRoot | undefined, offset: number): InlineLink | null {
  if (!inline) {
    return null;
  }

  return findLinkInInlineNode(inline, offset);
}

function findLinkInInlineNode(node: InlineASTNode, offset: number): InlineLink | null {
  if (offset < node.startOffset || offset > node.endOffset) {
    return null;
  }

  switch (node.type) {
    case "link":
      return node.href ? node : null;
    case "root":
    case "strong":
    case "emphasis":
    case "strikethrough":
    case "image":
      for (const child of node.children) {
        const link = findLinkInInlineNode(child, offset);

        if (link) {
          return link;
        }
      }

      return null;
    case "text":
    case "hardBreak":
    case "codeSpan":
    case "inlineMath":
    case "footnoteReference":
      return null;
  }
}

export function refreshMarkdownDecorations(view: EditorView): void {
  view.dispatch({
    effects: forceRefreshMarkdownDecorationsEffect.of(null)
  });
}

