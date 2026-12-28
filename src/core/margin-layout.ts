import type { Rect } from './types';

export type MarginSide = 'left' | 'right';
export interface MarginAnchor {
  side: MarginSide;
  x: number;
  y: number;
}

/** Area-weighted horizontal center chooses the nearest margin. Use the first
 * reading line as the leader anchor; select its outer edge, not its center. */
export function marginAnchor(rects: Rect[]): MarginAnchor | null {
  const valid = rects.filter(r => r.w > 0 && r.h > 0);
  if (!valid.length) return null;
  const area = valid.reduce((s, r) => s + r.w * r.h, 0);
  const center = valid.reduce((s, r) => s + (r.x + r.w / 2) * r.w * r.h, 0) / area;
  const side: MarginSide = center < 0.5 ? 'left' : 'right';
  const first = [...valid].sort((a, b) => a.y - b.y || a.x - b.x)[0];
  const line = valid.filter(r => Math.min(r.y+r.h, first.y+first.h) - Math.max(r.y, first.y) > Math.min(r.h, first.h) * 0.5);
  // In a two-column PDF, keep the leader on the chosen column.
  const column = line.filter(r => side === 'left' ? r.x+r.w/2 < 0.5 : r.x+r.w/2 >= 0.5);
  const candidates = column.length ? column : line;
  const edge = candidates.reduce((a,b) => side === 'left' ? (a.x <= b.x ? a : b) : (a.x+a.w >= b.x+b.w ? a : b));
  return { side, x: side === 'left' ? edge.x : edge.x+edge.w, y: edge.y+edge.h/2 };
}

export interface MarginItem {
  id: string;
  anchor: number;
  height: number;
}
export interface MarginPlacement extends MarginItem {
  top: number;
  /** Actual compact card height; the complete note remains available on tap. */
  size: number;
}

/** Order-preserving placement: move cards down, then back-propagate from
 * the lower boundary. Disjoint cards and ordered gutter endpoints prevent
 * crossings of the gutter segments. Dense pages use smaller cards. */
export function layoutMargin(items: MarginItem[], height: number, gap = 8): MarginPlacement[] {
  if (!items.length || height <= 0) return [];
  const padding = Math.min(4, height / 4);
  const room = height - padding * 2;
  const n = items.length;
  const spacing = Math.min(gap, room / (n * 4));
  const budget = Math.max(0, room - spacing * (n - 1));
  const sorted = [...items].sort((a,b) => a.anchor-b.anchor || a.id.localeCompare(b.id));
  const total = sorted.reduce((sum,item) => sum + Math.max(1,item.height),0);
  const factor = Math.min(1, budget / total);
  const result: MarginPlacement[] = [];
  let next = padding;
  for (const item of sorted) {
    const size = Math.max(0, item.height * factor);
    const top = Math.max(next, Math.min(height-padding-size, item.anchor-size/2));
    result.push({...item, top, size});
    next = top+size+spacing;
  }
  let bottom = height-padding;
  for (let i=result.length-1;i>=0;i--) {
    const item = result[i];
    item.top = Math.min(item.top, bottom-item.size);
    bottom = item.top-spacing;
  }
  return result;
}
