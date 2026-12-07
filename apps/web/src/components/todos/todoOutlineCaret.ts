export type TodoCaretTarget =
  | "start"
  | "end"
  | number
  | { readonly goalX: number; readonly edge: "top" | "bottom" };

export interface TodoFocusRequest {
  readonly key: string;
  readonly caret: TodoCaretTarget;
}

interface TodoSelectionOffsets {
  readonly start: number;
  readonly end: number;
  readonly collapsed: boolean;
}

function isNonEditableChip(node: Node): boolean {
  return (
    node instanceof HTMLElement &&
    (node.getAttribute("contenteditable") === "false" || node.dataset.todoMentionId !== undefined)
  );
}

function collectTextNodes(root: HTMLElement): Text[] {
  const nodes: Text[] = [];
  const walk = (parent: Node) => {
    for (let child = parent.firstChild; child !== null; child = child.nextSibling) {
      if (child.nodeType === Node.TEXT_NODE) {
        nodes.push(child as Text);
      } else if (child.nodeType === Node.ELEMENT_NODE && !isNonEditableChip(child)) {
        walk(child);
      }
    }
  };
  walk(root);
  return nodes;
}

/**
 * Reads plain text from a contentEditable surface while ignoring browser-inserted sentinel `<br>`
 * elements and `contentEditable={false}` mention chips.
 */
export function readEditableText(root: HTMLElement): string {
  const parts: string[] = [];
  const walk = (parent: Node) => {
    for (let child = parent.firstChild; child !== null; child = child.nextSibling) {
      if (child.nodeType === Node.TEXT_NODE) {
        parts.push(child.nodeValue ?? "");
      } else if (child instanceof HTMLElement) {
        if (isNonEditableChip(child)) continue;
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

function linearOffsetOfPoint(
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
      const children = node.childNodes;
      const limit = Math.min(targetOffset, children.length);
      for (let i = 0; i < limit; i++) {
        const child = children[i]!;
        if (!isNonEditableChip(child)) {
          total += subtreeTextLength(child);
        }
      }
      found = total;
      return true;
    }

    if (node.nodeType === Node.TEXT_NODE) {
      total += (node.nodeValue ?? "").length;
      return false;
    }
    if (isNonEditableChip(node)) return false;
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

function subtreeTextLength(node: Node): number {
  if (node.nodeType === Node.TEXT_NODE) return (node.nodeValue ?? "").length;
  if (isNonEditableChip(node)) return 0;
  if (node instanceof HTMLElement && node.tagName === "BR") {
    return node.nextSibling !== null ? 1 : 0;
  }
  let length = 0;
  for (let child = node.firstChild; child !== null; child = child.nextSibling) {
    length += subtreeTextLength(child);
  }
  return length;
}

function domPointForOffset(
  root: HTMLElement,
  targetOffset: number,
): { readonly node: Node; readonly offset: number } {
  const nodes = collectTextNodes(root);
  if (nodes.length === 0) return { node: root, offset: 0 };
  let remaining = Math.max(0, targetOffset);
  for (const textNode of nodes) {
    const len = textNode.nodeValue?.length ?? 0;
    if (remaining <= len) {
      return { node: textNode, offset: remaining };
    }
    remaining -= len;
  }
  const last = nodes.at(-1)!;
  return { node: last, offset: last.nodeValue?.length ?? 0 };
}

export function getSelectionOffsets(root: HTMLElement): TodoSelectionOffsets | null {
  const selection = root.ownerDocument.getSelection();
  if (selection === null || selection.rangeCount === 0) return null;
  if (selection.anchorNode === null || selection.focusNode === null) return null;
  const anchor = linearOffsetOfPoint(root, selection.anchorNode, selection.anchorOffset);
  const focus = linearOffsetOfPoint(root, selection.focusNode, selection.focusOffset);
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
  const a = domPointForOffset(root, anchor);
  const f = domPointForOffset(root, focus);
  selection.setBaseAndExtent(a.node, a.offset, f.node, f.offset);
}

export function setCaretOffset(root: HTMLElement, offset: number): void {
  setSelectionOffsets(root, offset, offset);
}

function visualLineRects(root: HTMLElement): ReadonlyArray<DOMRect> {
  const nodes = collectTextNodes(root);
  if (nodes.length === 0) return [];
  const first = nodes[0]!;
  const last = nodes.at(-1)!;
  const range = root.ownerDocument.createRange();
  range.setStart(first, 0);
  range.setEnd(last, last.nodeValue?.length ?? 0);
  const rawRects = [...range.getClientRects()].filter((rect) => rect.height > 0);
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

function charRectAt(root: HTMLElement, offset: number): DOMRect | null {
  const textLen = readEditableText(root).length;
  if (textLen === 0 || offset < 0 || offset >= textLen) return null;
  const start = domPointForOffset(root, offset);
  const end = domPointForOffset(root, offset + 1);
  const range = root.ownerDocument.createRange();
  range.setStart(start.node, start.offset);
  range.setEnd(end.node, end.offset);
  const rect = [...range.getClientRects()].find((candidate) => candidate.height > 0) ?? null;
  return rect;
}

export function measureCaretRect(root: HTMLElement): DOMRect | null {
  const selection = root.ownerDocument.getSelection();
  if (selection !== null && selection.rangeCount > 0) {
    const range = selection.getRangeAt(0).cloneRange();
    range.collapse(true);
    const live = [...range.getClientRects()].find((rect) => rect.height > 0);
    if (live !== undefined) return live;
  }

  const textLen = readEditableText(root).length;
  const offsets = getSelectionOffsets(root);
  if (textLen > 0 && offsets !== null) {
    if (offsets.start < textLen) {
      const next = charRectAt(root, offsets.start);
      if (next !== null) return new DOMRect(next.left, next.top, 0, next.height);
    }
    if (offsets.start > 0) {
      const prev = charRectAt(root, offsets.start - 1);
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
  textLen: number,
): number {
  const tol = Math.max(4, line.height * 0.5);
  const onLine = (rect: DOMRect | null) => rect !== null && Math.abs(rect.top - line.top) <= tol;

  let bestOffset = Math.max(0, Math.min(seedOffset, textLen));
  let bestDistance = Number.POSITIVE_INFINITY;

  const minCandidate = Math.max(0, bestOffset - 2);
  const maxCandidate = Math.min(textLen, bestOffset + 2);
  for (let offset = minCandidate; offset <= maxCandidate; offset++) {
    let x: number | null = null;
    if (offset < textLen) {
      const next = charRectAt(root, offset);
      if (onLine(next)) x = next!.left;
    }
    if (x === null && offset > 0) {
      const prev = charRectAt(root, offset - 1);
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
  const textLen = readEditableText(root).length;
  const tol = Math.max(4, line.height * 0.5);
  let bestOffset = 0;
  let bestDistance = Number.POSITIVE_INFINITY;

  for (let i = 0; i < textLen; i++) {
    const rect = charRectAt(root, i);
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
  const textLen = readEditableText(root).length;
  if (textLen === 0) return 0;
  const midY = line.top + line.height / 2;

  if (goalX <= line.left + 1) {
    if (lineIndex === 0) return 0;
    const probed = nativeCaretPoint(root.ownerDocument, line.left + 1, midY);
    const mapped = probed === null ? null : linearOffsetOfPoint(root, probed.node, probed.offset);
    return mapped === null ? scanOffsetOnLine(root, line, line.left) : mapped;
  }

  if (goalX >= line.right - 1) {
    if (lineIndex === lineCount - 1) return textLen;
    const probed = nativeCaretPoint(
      root.ownerDocument,
      Math.max(line.left + 1, line.right - 1),
      midY,
    );
    const mapped = probed === null ? null : linearOffsetOfPoint(root, probed.node, probed.offset);
    return mapped === null
      ? scanOffsetOnLine(root, line, line.right)
      : refineOffsetOnLine(root, line, line.right, mapped, textLen);
  }

  const probed = nativeCaretPoint(root.ownerDocument, goalX, midY);
  const mapped = probed === null ? null : linearOffsetOfPoint(root, probed.node, probed.offset);
  if (mapped !== null) {
    return refineOffsetOnLine(root, line, goalX, mapped, textLen);
  }
  return scanOffsetOnLine(root, line, goalX);
}

export function caretOffsetFromPoint(root: HTMLElement, clientX: number, clientY: number): number {
  const textLen = readEditableText(root).length;
  if (textLen === 0) return 0;

  const lines = visualLineRects(root);
  if (lines.length === 0) {
    const probed = nativeCaretPoint(root.ownerDocument, clientX, clientY);
    const mapped = probed === null ? null : linearOffsetOfPoint(root, probed.node, probed.offset);
    return mapped ?? textLen;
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
