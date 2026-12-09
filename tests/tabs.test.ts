// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import { closeTab, loadTabs, openTab, saveTabs } from '../src/core/tabs';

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
});
