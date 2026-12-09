/** 阅读器标签页：只保存论文 ID，标题从 store 实时读取。 */

const TABS_KEY = 'paper-reader.tabs';

export interface TabState {
  tabs: string[];
  active: string | null;
}

export function loadTabs(): string[] {
  try {
    const raw = localStorage.getItem(TABS_KEY);
    if (!raw) return [];
    const value: unknown = JSON.parse(raw);
    if (!Array.isArray(value)) return [];
    return [...new Set(value.filter((id): id is string => typeof id === 'string' && !!id))];
  } catch {
    return [];
  }
}

export function saveTabs(tabs: string[]): void {
  try {
    localStorage.setItem(TABS_KEY, JSON.stringify(tabs));
  } catch {
    /* 标签页状态丢失不影响阅读 */
  }
}

export function openTab(tabs: string[], id: string): string[] {
  return tabs.includes(id) ? tabs : [...tabs, id];
}

/** 关闭标签页，并返回关闭后应激活的标签（没有则回到论文库）。 */
export function closeTab(tabs: string[], id: string, active: string | null): TabState {
  const idx = tabs.indexOf(id);
  const next = tabs.filter((x) => x !== id);
  if (active !== id) return { tabs: next, active };
  const fallback = next[idx] ?? next[idx - 1] ?? null;
  return { tabs: next, active: fallback };
}

/** 拖动排序：把 id 移到第 to 个位置；位置不变时返回原数组。 */
export function moveTab(tabs: string[], id: string, to: number): string[] {
  const from = tabs.indexOf(id);
  if (from < 0) return tabs;
  const target = Math.max(0, Math.min(tabs.length - 1, to));
  if (from === target) return tabs;
  const next = [...tabs];
  next.splice(from, 1);
  next.splice(target, 0, id);
  return next;
}
