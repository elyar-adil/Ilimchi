import { describe, expect, it } from 'vitest';
import {
  buildTagTree,
  isTagInBranch,
  normalizeTagPath,
  removeTagBranch,
  renameTagBranch,
} from '../src/core/tags';

describe('hierarchical paper tags', () => {
  it('normalizes slash-delimited paths and identifies descendants', () => {
    expect(normalizeTagPath('  Vision /   3D /  Reconstruction  ')).toBe('Vision / 3D / Reconstruction');
    expect(isTagInBranch('Vision / 3D / Reconstruction', 'Vision')).toBe(true);
    expect(isTagInBranch('Vision', 'Vision / 3D')).toBe(false);
  });

  it('builds a sorted tree with distinct-paper counts', () => {
    const tree = buildTagTree([
      { id: 'p1', tags: ['AI/World Models', 'AI/Generative Models'] },
      { id: 'p2', tags: ['AI/World Models', 'Vision/3D'] },
      { id: 'p3', tags: ['Vision'] },
    ]);

    expect(tree.map((node) => node.name)).toEqual(['AI', 'Vision']);
    expect(tree[0].count).toBe(2);
    expect(tree[0].children.map((node) => node.name)).toEqual(['Generative Models', 'World Models']);
    expect(tree[0].children[1].count).toBe(2);
    expect(tree[1].count).toBe(2);
    expect(tree[1].children[0].count).toBe(1);
  });

  it('renames an entire branch and merges duplicate paths', () => {
    expect(renameTagBranch(
      ['AI/World Models', 'AI/Generative Models', 'Vision/3D', 'AI/World Models'],
      'AI',
      'Machine Learning',
    )).toEqual([
      'Machine Learning / World Models',
      'Machine Learning / Generative Models',
      'Vision / 3D',
    ]);
  });

  it('removes a branch without touching similarly named categories', () => {
    expect(removeTagBranch(
      ['AI/World Models', 'AI/Generative Models', 'AI Safety', 'Vision/3D'],
      'AI',
    )).toEqual(['AI Safety', 'Vision / 3D']);
  });
});
