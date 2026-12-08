export interface TagNode {
  name: string;
  path: string;
  /** Number of distinct papers tagged directly or through any descendant. */
  count: number;
  children: TagNode[];
}

export interface PaperTagSource {
  id: string;
  tags: readonly string[];
}

export const TAG_PATH_SEPARATOR = ' / ';

export function tagSegments(value: string): string[] {
  return value.split('/').map((part) => part.trim()).filter(Boolean);
}

/** Normalize a slash-delimited category path without changing its hierarchy. */
export function normalizeTagPath(value: string): string {
  return tagSegments(value).join(TAG_PATH_SEPARATOR);
}

export function tagLeaf(value: string): string {
  const parts = tagSegments(value);
  return parts[parts.length - 1] ?? value.trim();
}

export function isTagInBranch(value: string, branch: string): boolean {
  const path = normalizeTagPath(value);
  const root = normalizeTagPath(branch);
  return !!path && !!root && (path === root || path.startsWith(root + TAG_PATH_SEPARATOR));
}

/** Move a category and all its descendants. Colliding paths are merged. */
export function renameTagBranch(tags: readonly string[], from: string, to: string): string[] {
  const source = normalizeTagPath(from);
  const target = normalizeTagPath(to);
  if (!source || !target) return [...new Set(tags.map(normalizeTagPath).filter(Boolean))];
  const moved = tags.map((raw) => {
    const path = normalizeTagPath(raw);
    return isTagInBranch(path, source) ? target + path.slice(source.length) : path;
  });
  return [...new Set(moved.filter(Boolean))];
}

/** Remove a category and every descendant from a paper's tag list. */
export function removeTagBranch(tags: readonly string[], branch: string): string[] {
  return tags.map(normalizeTagPath).filter((tag) => !!tag && !isTagInBranch(tag, branch));
}

/** Build a sorted tree. Counts are distinct papers, not tag occurrences. */
export function buildTagTree(papers: readonly PaperTagSource[]): TagNode[] {
  const paperIdsByPath = new Map<string, Set<string>>();

  for (const paper of papers) {
    for (const raw of paper.tags ?? []) {
      const parts = tagSegments(raw);
      for (let i = 1; i <= parts.length; i++) {
        const path = parts.slice(0, i).join(TAG_PATH_SEPARATOR);
        let ids = paperIdsByPath.get(path);
        if (!ids) {
          ids = new Set<string>();
          paperIdsByPath.set(path, ids);
        }
        ids.add(paper.id);
      }
    }
  }

  const nodes = new Map<string, TagNode>();
  const roots: TagNode[] = [];
  const paths = [...paperIdsByPath.keys()].sort((a, b) => {
    const depth = tagSegments(a).length - tagSegments(b).length;
    return depth || compareTagPaths(a, b);
  });

  for (const path of paths) {
    const parts = tagSegments(path);
    const parentPath = parts.slice(0, -1).join(TAG_PATH_SEPARATOR);
    const node: TagNode = {
      name: parts[parts.length - 1],
      path,
      count: paperIdsByPath.get(path)?.size ?? 0,
      children: [],
    };
    nodes.set(path, node);
    const parent = nodes.get(parentPath);
    if (parent) parent.children.push(node);
    else roots.push(node);
  }

  const sortChildren = (items: TagNode[]) => {
    items.sort((a, b) => compareTagPaths(a.name, b.name));
    for (const item of items) sortChildren(item.children);
  };
  sortChildren(roots);
  return roots;
}

export function compareTagPaths(a: string, b: string): number {
  return a.localeCompare(b, 'zh-Hans-CN', { numeric: true, sensitivity: 'base' });
}
