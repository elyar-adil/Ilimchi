// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import { closeTab, loadTabs, moveTab, openTab, saveTabs } from '../src/core/tabs';

describe('阅读器标签页', () => {
  it('重复打开同一篇论文不会新增标签', () => {
    expect(openTab(['a', 'b'], 'b')).toEqual(['a', 'b']);
    expect(openTab(['a', 'b'], 'c')).toEqual(['a', 'b', 'c']);
  });

  it('关闭非当前标签不影响当前论文', () => {
    expect(closeTab(['a', 'b', 'c'], 'a', 'b')).toEqual({ tabs: ['b', 'c'], active: 'b' });
  });

  it('关闭当前标签后激活相邻标签', () => {
    expect(closeTab(['a', 'b', 'c'], 'b', 'b')).toEqual({ tabs: ['a', 'c'], active: 'c' });
    expect(closeTab(['a', 'b', 'c'], 'c', 'c')).toEqual({ tabs: ['a', 'b'], active: 'b' });
  });

  it('关闭最后一个标签后回到论文库', () => {
    expect(closeTab(['a'], 'a', 'a')).toEqual({ tabs: [], active: null });
  });

  it('读写标签列表时去重并忽略无效值', () => {
    saveTabs(['a', 'a', 1 as unknown as string, 'b']);
    expect(loadTabs()).toEqual(['a', 'b']);
  });

  it('拖动排序：移动到指定位置', () => {
    expect(moveTab(['a', 'b', 'c'], 'a', 2)).toEqual(['b', 'c', 'a']);
    expect(moveTab(['a', 'b', 'c'], 'c', 0)).toEqual(['c', 'a', 'b']);
  });

  it('拖动排序：越界与原地不动时返回原数组', () => {
    const tabs = ['a', 'b', 'c'];
    expect(moveTab(tabs, 'a', 9)).toEqual(['b', 'c', 'a']);
    expect(moveTab(tabs, 'a', -3)).toEqual(['a', 'b', 'c']);
    expect(moveTab(tabs, 'b', 1)).toBe(tabs);
    expect(moveTab(tabs, 'zzz', 0)).toBe(tabs);
  });
});
