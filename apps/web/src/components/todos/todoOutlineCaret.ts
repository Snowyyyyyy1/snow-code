import { findTodoLinks } from "@t3tools/client-runtime/state/todoLinks";
import {
  encodeInlineTodoMention,
  parseTodoInlineSegments,
} from "@t3tools/client-runtime/state/todoMention";
import { ThreadId } from "@t3tools/contracts";

export type TodoCaretTarget =
  | "start"
  | "end"
  /** Raw character offset in `Todo.text`. */
  | number
  | { readonly goalX: number; readonly edge: "top" | "bottom" };

export interface TodoFocusRequest {
  readonly key: string;
  readonly caret: TodoCaretTarget;
}

export interface InlineMentionHost {
  readonly key: string;
  readonly threadId: ThreadId;
  readonly element: HTMLSpanElement;
}

interface TodoSelectionOffsets {
  readonly start: number;
  readonly end: number;
  readonly collapsed: boolean;
}

const TODO_LINK_HIGHLIGHT_NAME = "todo-link";

function isInlineMentionChip(node: Node): node is HTMLElement {
  return node instanceof HTMLElement && node.dataset.todoInlineMentionId !== undefined;
}

function isNonEditableSkip(node: Node): boolean {
  if (!(node instanceof HTMLElement)) return false;
  if (node.dataset.todoInlineMentionId !== undefined) return false;
  return (
    node.dataset.todoLegacyMentionId !== undefined ||
    node.getAttribute("contenteditable") === "false" ||
    node.dataset.todoMentionId !== undefined
  );
}

type AtomicUnit =
  | { readonly kind: "text"; readonly node: Text }
  | { readonly kind: "chip"; readonly node: HTMLElement };

function collectAtomicUnits(root: HTMLElement): AtomicUnit[] {
  const units: AtomicUnit[] = [];
  const walk = (parent: Node) => {
    for (let child = parent.firstChild; child !== null; child = child.nextSibling) {
      if (child.nodeType === Node.TEXT_NODE) {
        units.push({ kind: "text", node: child as Text });
      } else if (isInlineMentionChip(child)) {
        units.push({ kind: "chip", node: child });
      } else if (child.nodeType === Node.ELEMENT_NODE && !isNonEditableSkip(child)) {
        walk(child);
      }
    }
  };
  walk(root);
  return units;
}

/**
 * Serializes a contentEditable surface (or inactive content surface) back into `Todo.text`,
 * converting inline mention chip hosts back into their inline tokens while ignoring sentinel
 * `<br>` elements and legacy trailing mention chips.
 */
export function readEditableText(root: HTMLElement): string {
  const parts: string[] = [];
  const walk = (parent: Node) => {
    for (let child = parent.firstChild; child !== null; child = child.nextSibling) {
      if (child.nodeType === Node.TEXT_NODE) {
        parts.push(child.nodeValue ?? "");
      } else if (isInlineMentionChip(child)) {
        const id = child.dataset.todoInlineMentionId;
        if (id !== undefined && id !== "") {
          parts.push(encodeInlineTodoMention(ThreadId.make(id)));
        }
      } else if (child instanceof HTMLElement) {
        if (isNonEditableSkip(child)) continue;
        if (child.tagName === "BR") {
          // A trailing `<br>` with no following content is the browser's empty-line sentinel.
          if (child.nextSibling !== null) parts.push("\n");
        } else {
          if (parts.length > 0 && (child.tagName === "DIV" || child.tagName === "P")) {
            parts.push("\n");
          }
          walk(child);
        }
      }
    }
  };
  walk(root);
  return parts.join("").replace(/\r\n?/g, "\n");
}

function editorUnitLength(root: HTMLElement): number {
  let length = 0;
  for (const unit of collectAtomicUnits(root)) {
    length += unit.kind === "text" ? (unit.node.nodeValue?.length ?? 0) : 1;
  }
  return length;
}

function subtreeEditorLength(node: Node): number {
  if (node.nodeType === Node.TEXT_NODE) return (node.nodeValue ?? "").length;
  if (isInlineMentionChip(node)) return 1;
  if (isNonEditableSkip(node)) return 0;
  if (node instanceof HTMLElement && node.tagName === "BR") {
    return node.nextSibling !== null ? 1 : 0;
  }
  let length = 0;
  for (let child = node.firstChild; child !== null; child = child.nextSibling) {
    length += subtreeEditorLength(child);
  }
  return length;
}

function linearEditorOffsetOfPoint(
  root: HTMLElement,
  targetNode: Node,
  targetOffset: number,
): number | null {
  if (targetNode !== root && !root.contains(targetNode)) return null;
  let total = 0;
  let found: number | null = null;

  const walk = (node: Node): boolean => {
    if (node === targetNode) {
      if (node.nodeType === Node.TEXT_NODE) {
        found = total + Math.min(targetOffset, (node.nodeValue ?? "").length);
        return true;
      }
      if (isInlineMentionChip(node)) {
        found = total + (targetOffset > 0 ? 1 : 0);
        return true;
      }
      const children = node.childNodes;
      const limit = Math.min(targetOffset, children.length);
      for (let i = 0; i < limit; i++) {
        total += subtreeEditorLength(children[i]!);
      }
      found = total;
      return true;
    }

    if (node.nodeType === Node.TEXT_NODE) {
      total += (node.nodeValue ?? "").length;
      return false;
    }
    if (isInlineMentionChip(node)) {
      if (node.contains(targetNode)) {
        found = total + 1;
        return true;
      }
      total += 1;
      return false;
    }
    if (isNonEditableSkip(node)) return false;
    if (node instanceof HTMLElement && node.tagName === "BR" && node.nextSibling !== null) {
      total += 1;
      return false;
    }

    for (let child = node.firstChild; child !== null; child = child.nextSibling) {
      if (walk(child)) return true;
    }
    return false;
  };

  walk(root);
  return found;
}

function domPointForEditorOffset(
  root: HTMLElement,
  targetOffset: number,
): { readonly node: Node; readonly offset: number } {
  const units = collectAtomicUnits(root);
  if (units.length === 0) return { node: root, offset: 0 };
  let remaining = Math.max(0, targetOffset);

  for (let i = 0; i < units.length; i++) {
    const unit = units[i]!;
    if (unit.kind === "text") {
      const len = unit.node.nodeValue?.length ?? 0;
      if (remaining <= len) {
        return { node: unit.node, offset: remaining };
      }
      remaining -= len;
    } else {
      const parent = unit.node.parentNode ?? root;
      const childIndex = [...parent.childNodes].indexOf(unit.node);
      if (remaining === 0) {
        const prev = units[i - 1];
        if (prev?.kind === "text") {
          return { node: prev.node, offset: prev.node.nodeValue?.length ?? 0 };
        }
        return { node: parent, offset: Math.max(0, childIndex) };
      }
      remaining -= 1;
      if (remaining === 0) {
        const next = units[i + 1];
        if (next?.kind === "text") {
          return { node: next.node, offset: 0 };
        }
        return { node: parent, offset: childIndex + 1 };
      }
    }
  }

  const last = units.at(-1)!;
  if (last.kind === "text") {
    return { node: last.node, offset: last.node.nodeValue?.length ?? 0 };
  }
  const parent = last.node.parentNode ?? root;
  return { node: parent, offset: parent.childNodes.length };
}

/** Returns existing live inline chip hosts still mounted inside `root`. */
export function collectMountedChipHosts(root: HTMLElement): ReadonlyArray<InlineMentionHost> {
  const mounted: InlineMentionHost[] = [];
  for (let child = root.firstChild; child !== null; child = child.nextSibling) {
    if (!isInlineMentionChip(child)) continue;
    const key = child.dataset.todoChipKey;
    const threadId = child.dataset.todoInlineMentionId;
    if (key !== undefined && threadId !== undefined && threadId !== "") {
      mounted.push({ key, threadId: ThreadId.make(threadId), element: child as HTMLSpanElement });
    }
  }
  return mounted;
}

/**
 * Reconciles `root`'s imperative DOM children to match `rawText` (text nodes + `contentEditable={false}`
 * portal hosts for inline mention chips), reusing existing host elements so React portals stay mounted.
 */
export function syncEditableDom(
  root: HTMLElement,
  rawText: string,
): ReadonlyArray<InlineMentionHost> {
  const segments = parseTodoInlineSegments(rawText);
  const hostByKey = new Map(
    collectMountedChipHosts(root).map((host) => [host.key, host.element] as const),
  );
  const counts = new Map<ThreadId, number>();
  const nextHosts: InlineMentionHost[] = [];
  const desiredNodes: Node[] = [];

  for (const segment of segments) {
    if (segment.type === "text") {
      desiredNodes.push(root.ownerDocument.createTextNode(segment.text));
      continue;
    }
    // Keep a text node before an initial or adjacent chip so Chromium always renders a blinking caret.
    if (desiredNodes.length === 0 || desiredNodes.at(-1)!.nodeType !== Node.TEXT_NODE) {
      desiredNodes.push(root.ownerDocument.createTextNode(""));
    }
    const index = counts.get(segment.threadId) ?? 0;
    counts.set(segment.threadId, index + 1);
    const key = `${segment.threadId}:${index}`;
    let span = hostByKey.get(key);
    if (span === undefined) {
      span = root.ownerDocument.createElement("span");
      span.setAttribute("contenteditable", "false");
      span.dataset.todoChipKey = key;
      span.dataset.todoMentionId = segment.threadId;
      span.dataset.todoInlineMentionId = segment.threadId;
      span.className = "mx-0.5 inline-flex align-middle select-none";
    }
    nextHosts.push({ key, threadId: segment.threadId, element: span });
    desiredNodes.push(span);
  }

  if (nextHosts.length > 0 && desiredNodes.at(-1)?.nodeType !== Node.TEXT_NODE) {
    desiredNodes.push(root.ownerDocument.createTextNode(""));
  }

  root.replaceChildren(...desiredNodes);
  return nextHosts;
}

export function getSelectionOffsets(root: HTMLElement): TodoSelectionOffsets | null {
  const selection = root.ownerDocument.getSelection();
  if (selection === null || selection.rangeCount === 0) return null;
  if (selection.anchorNode === null || selection.focusNode === null) return null;
  const anchor = linearEditorOffsetOfPoint(root, selection.anchorNode, selection.anchorOffset);
  const focus = linearEditorOffsetOfPoint(root, selection.focusNode, selection.focusOffset);
  if (anchor === null || focus === null) return null;
  return {
    start: Math.min(anchor, focus),
    end: Math.max(anchor, focus),
    collapsed: anchor === focus,
  };
}

export function setSelectionOffsets(root: HTMLElement, anchor: number, focus: number): void {
  const selection = root.ownerDocument.getSelection();
  if (selection === null) return;
  const a = domPointForEditorOffset(root, anchor);
  const f = domPointForEditorOffset(root, focus);
  selection.setBaseAndExtent(a.node, a.offset, f.node, f.offset);
}

export function setCaretOffset(root: HTMLElement, offset: number): void {
  setSelectionOffsets(root, offset, offset);
}

function unitRectAt(root: HTMLElement, editorOffset: number): DOMRect | null {
  const totalLen = editorUnitLength(root);
  if (totalLen === 0 || editorOffset < 0 || editorOffset >= totalLen) return null;
  let remaining = editorOffset;
  for (const unit of collectAtomicUnits(root)) {
    if (unit.kind === "text") {
      const len = unit.node.nodeValue?.length ?? 0;
      if (remaining < len) {
        const range = root.ownerDocument.createRange();
        range.setStart(unit.node, remaining);
        range.setEnd(unit.node, remaining + 1);
        return [...range.getClientRects()].find((rect) => rect.height > 0) ?? null;
      }
      remaining -= len;
    } else {
      if (remaining === 0) {
        const rect = unit.node.getBoundingClientRect();
        return rect.height > 0 ? rect : null;
      }
      remaining -= 1;
    }
  }
  return null;
}

function visualLineRects(root: HTMLElement): ReadonlyArray<DOMRect> {
  const rawRects: DOMRect[] = [];
  for (const unit of collectAtomicUnits(root)) {
    if (unit.kind === "text") {
      const len = unit.node.nodeValue?.length ?? 0;
      if (len === 0) continue;
      const range = root.ownerDocument.createRange();
      range.setStart(unit.node, 0);
      range.setEnd(unit.node, len);
      for (const rect of range.getClientRects()) {
        if (rect.height > 0) rawRects.push(rect);
      }
    } else {
      const rect = unit.node.getBoundingClientRect();
      if (rect.height > 0) rawRects.push(rect);
    }
  }
  if (rawRects.length === 0) return [];

  rawRects.sort((a, b) => a.top - b.top || a.left - b.left);
  const merged: Array<{ left: number; top: number; right: number; bottom: number }> = [];
  for (const rect of rawRects) {
    const current = merged.at(-1);
    if (
      current !== undefined &&
      Math.abs(rect.top - current.top) < Math.max(4, (current.bottom - current.top) * 0.5)
    ) {
      current.left = Math.min(current.left, rect.left);
      current.right = Math.max(current.right, rect.right);
      current.top = Math.min(current.top, rect.top);
      current.bottom = Math.max(current.bottom, rect.bottom);
    } else {
      merged.push({ left: rect.left, top: rect.top, right: rect.right, bottom: rect.bottom });
    }
  }
  return merged.map(
    (line) => new DOMRect(line.left, line.top, line.right - line.left, line.bottom - line.top),
  );
}

export function measureCaretRect(root: HTMLElement): DOMRect | null {
  const selection = root.ownerDocument.getSelection();
  if (selection !== null && selection.rangeCount > 0) {
    const range = selection.getRangeAt(0).cloneRange();
    range.collapse(true);
    const live = [...range.getClientRects()].find((rect) => rect.height > 0);
    if (live !== undefined) return live;
  }

  const totalLen = editorUnitLength(root);
  const offsets = getSelectionOffsets(root);
  if (totalLen > 0 && offsets !== null) {
    if (offsets.start < totalLen) {
      const next = unitRectAt(root, offsets.start);
      if (next !== null) return new DOMRect(next.left, next.top, 0, next.height);
    }
    if (offsets.start > 0) {
      const prev = unitRectAt(root, offsets.start - 1);
      if (prev !== null) return new DOMRect(prev.right, prev.top, 0, prev.height);
    }
  }

  const box = root.getBoundingClientRect();
  if (box.height === 0 && box.width === 0) return null;
  const style = root.ownerDocument.defaultView?.getComputedStyle(root);
  const paddingLeft = Number.parseFloat(style?.paddingLeft ?? "0") || 0;
  const paddingTop = Number.parseFloat(style?.paddingTop ?? "0") || 0;
  const lineHeight = Number.parseFloat(style?.lineHeight ?? "20") || 20;
  return new DOMRect(box.left + paddingLeft, box.top + paddingTop, 0, lineHeight);
}

export function isCaretOnEdgeVisualLine(root: HTMLElement, edge: "top" | "bottom"): boolean {
  const lines = visualLineRects(root);
  if (lines.length <= 1) return true;
  const caret = measureCaretRect(root);
  if (caret === null) return true;
  const target = edge === "top" ? lines[0]! : lines.at(-1)!;
  const tolerance = Math.max(4, target.height * 0.5);
  return edge === "top"
    ? caret.top <= target.top + tolerance
    : caret.bottom >= target.bottom - tolerance;
}

function nativeCaretPoint(
  doc: Document,
  clientX: number,
  clientY: number,
): { readonly node: Node; readonly offset: number } | null {
  const docWithCaret = doc as Document & {
    caretPositionFromPoint?: (x: number, y: number) => { offsetNode: Node; offset: number } | null;
    caretRangeFromPoint?: (x: number, y: number) => Range | null;
  };
  const position = docWithCaret.caretPositionFromPoint?.(clientX, clientY);
  if (position !== null && position !== undefined) {
    return { node: position.offsetNode, offset: position.offset };
  }
  const range = docWithCaret.caretRangeFromPoint?.(clientX, clientY);
  if (range !== null && range !== undefined) {
    return { node: range.startContainer, offset: range.startOffset };
  }
  return null;
}

function refineOffsetOnLine(
  root: HTMLElement,
  line: DOMRect,
  goalX: number,
  seedOffset: number,
  totalLen: number,
): number {
  const tol = Math.max(4, line.height * 0.5);
  const onLine = (rect: DOMRect | null) => rect !== null && Math.abs(rect.top - line.top) <= tol;

  let bestOffset = Math.max(0, Math.min(seedOffset, totalLen));
  let bestDistance = Number.POSITIVE_INFINITY;

  const minCandidate = Math.max(0, bestOffset - 2);
  const maxCandidate = Math.min(totalLen, bestOffset + 2);
  for (let offset = minCandidate; offset <= maxCandidate; offset++) {
    let x: number | null = null;
    if (offset < totalLen) {
      const next = unitRectAt(root, offset);
      if (onLine(next)) x = next!.left;
    }
    if (x === null && offset > 0) {
      const prev = unitRectAt(root, offset - 1);
      if (onLine(prev)) x = prev!.right;
    }
    if (x === null) continue;
    const distance = Math.abs(x - goalX);
    if (distance < bestDistance) {
      bestDistance = distance;
      bestOffset = offset;
    }
  }
  return bestOffset;
}

function scanOffsetOnLine(root: HTMLElement, line: DOMRect, goalX: number): number {
  const totalLen = editorUnitLength(root);
  const tol = Math.max(4, line.height * 0.5);
  let bestOffset = 0;
  let bestDistance = Number.POSITIVE_INFINITY;

  for (let i = 0; i < totalLen; i++) {
    const rect = unitRectAt(root, i);
    if (rect === null || Math.abs(rect.top - line.top) > tol) continue;
    const leftDist = Math.abs(rect.left - goalX);
    if (leftDist < bestDistance) {
      bestDistance = leftDist;
      bestOffset = i;
    }
    const rightDist = Math.abs(rect.right - goalX);
    if (rightDist < bestDistance) {
      bestDistance = rightDist;
      bestOffset = i + 1;
    }
  }
  return bestOffset;
}

function offsetOnVisualLine(
  root: HTMLElement,
  line: DOMRect,
  goalX: number,
  lineIndex: number,
  lineCount: number,
): number {
  const totalLen = editorUnitLength(root);
  if (totalLen === 0) return 0;
  const midY = line.top + line.height / 2;

  if (goalX <= line.left + 1) {
    if (lineIndex === 0) return 0;
    const probed = nativeCaretPoint(root.ownerDocument, line.left + 1, midY);
    const mapped =
      probed === null ? null : linearEditorOffsetOfPoint(root, probed.node, probed.offset);
    return mapped === null ? scanOffsetOnLine(root, line, line.left) : mapped;
  }

  if (goalX >= line.right - 1) {
    if (lineIndex === lineCount - 1) return totalLen;
    const probed = nativeCaretPoint(
      root.ownerDocument,
      Math.max(line.left + 1, line.right - 1),
      midY,
    );
    const mapped =
      probed === null ? null : linearEditorOffsetOfPoint(root, probed.node, probed.offset);
    return mapped === null
      ? scanOffsetOnLine(root, line, line.right)
      : refineOffsetOnLine(root, line, line.right, mapped, totalLen);
  }

  const probed = nativeCaretPoint(root.ownerDocument, goalX, midY);
  const mapped =
    probed === null ? null : linearEditorOffsetOfPoint(root, probed.node, probed.offset);
  if (mapped !== null) {
    return refineOffsetOnLine(root, line, goalX, mapped, totalLen);
  }
  return scanOffsetOnLine(root, line, goalX);
}

/** Returns the editor-unit caret offset at `(clientX, clientY)` inside `root`. */
export function caretOffsetFromPoint(root: HTMLElement, clientX: number, clientY: number): number {
  const totalLen = editorUnitLength(root);
  if (totalLen === 0) return 0;

  const lines = visualLineRects(root);
  if (lines.length === 0) {
    const probed = nativeCaretPoint(root.ownerDocument, clientX, clientY);
    const mapped =
      probed === null ? null : linearEditorOffsetOfPoint(root, probed.node, probed.offset);
    return mapped ?? totalLen;
  }

  let closestIndex = 0;
  let closestDist = Number.POSITIVE_INFINITY;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const dist =
      clientY < line.top ? line.top - clientY : clientY > line.bottom ? clientY - line.bottom : 0;
    if (dist < closestDist) {
      closestDist = dist;
      closestIndex = i;
    }
  }
  return offsetOnVisualLine(root, lines[closestIndex]!, clientX, closestIndex, lines.length);
}

/** Returns the editor-unit caret offset on the top/bottom visual line closest to `goalX`. */
export function caretOffsetForGoalX(
  root: HTMLElement,
  goalX: number,
  edge: "top" | "bottom",
): number {
  const lines = visualLineRects(root);
  if (lines.length === 0) return 0;
  const index = edge === "top" ? 0 : lines.length - 1;
  return offsetOnVisualLine(root, lines[index]!, goalX, index, lines.length);
}

interface ActiveLinkRange {
  readonly range: Range;
  readonly href: string;
}

function collectActiveLinkRanges(root: HTMLElement): ReadonlyArray<ActiveLinkRange> {
  const results: ActiveLinkRange[] = [];
  for (const unit of collectAtomicUnits(root)) {
    if (unit.kind !== "text") continue;
    const text = unit.node.nodeValue ?? "";
    for (const link of findTodoLinks(text)) {
      const range = root.ownerDocument.createRange();
      range.setStart(unit.node, link.start);
      range.setEnd(unit.node, link.end);
      results.push({ range, href: link.href });
    }
  }
  return results;
}

/** Highlights URLs in the active contentEditable line using CSS Custom Highlight API when available. */
export function syncActiveLinkHighlights(root: HTMLElement | null): void {
  const view = root?.ownerDocument.defaultView ?? (typeof window === "undefined" ? null : window);
  const cssHighlights = (view as (Window & { CSS?: { highlights?: HighlightRegistry } }) | null)
    ?.CSS?.highlights;
  const HighlightCtor = (view as (Window & { Highlight?: typeof Highlight }) | null)?.Highlight;
  if (cssHighlights === undefined || HighlightCtor === undefined) return;
  if (root === null) {
    cssHighlights.delete(TODO_LINK_HIGHLIGHT_NAME);
    return;
  }
  const ranges = collectActiveLinkRanges(root).map((entry) => entry.range);
  if (ranges.length === 0) {
    cssHighlights.delete(TODO_LINK_HIGHLIGHT_NAME);
  } else {
    cssHighlights.set(TODO_LINK_HIGHLIGHT_NAME, new HighlightCtor(...ranges));
  }
}

/** Finds a link href under `(clientX, clientY)` inside the active contentEditable element. */
export function linkHrefAtPoint(
  root: HTMLElement,
  clientX: number,
  clientY: number,
): string | null {
  for (const entry of collectActiveLinkRanges(root)) {
    for (const rect of entry.range.getClientRects()) {
      if (
        clientX >= rect.left &&
        clientX <= rect.right &&
        clientY >= rect.top &&
        clientY <= rect.bottom
      ) {
        return entry.href;
      }
    }
  }
  return null;
}
