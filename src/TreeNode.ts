export interface TreeNode {
  id: string;
  field_index: number;
  children: TreeNode[];
  path: string;
}

export const isChartableLeafNode = (node: TreeNode): boolean =>
  node.field_index > 0 && node.children.length === 0;

export const chartableChildNodes = (node: TreeNode): readonly TreeNode[] =>
  node.children.filter(isChartableLeafNode);

export const isChartableNode = (node: TreeNode): boolean =>
  node.field_index > 0 || chartableChildNodes(node).length > 0;

export const findTreeNodeByPath = (root: TreeNode, path: string): TreeNode | null => {
  if (root.path === path) {
    return root;
  }

  for (const child of root.children) {
    if (child.path !== path && !path.startsWith(`${child.path} > `)) {
      continue;
    }

    const match = findTreeNodeByPath(child, path);
    if (match) {
      return match;
    }
  }

  return null;
};

type TreeFilter = (matches: (id: string) => boolean) => TreeNode;
const indexedFilters = new WeakMap<TreeNode, TreeFilter>();

export const registerIndexedTreeFilter = (tree: TreeNode, filter: TreeFilter): void => {
  indexedFilters.set(tree, filter);
};

export const filterTree = (tree: TreeNode, keyword?: string): TreeNode => {
  if (!keyword || keyword.length < 3) return tree;
  const ignoreCase = keyword === keyword.toLowerCase();
  const matches = (id: string) => (ignoreCase ? id.toLowerCase() : id).includes(keyword);
  const indexed = indexedFilters.get(tree);
  if (indexed) return indexed(matches);

  // A matching node keeps its subtree. Only ancestors of matches need new arrays.
  const visit = (node: TreeNode): TreeNode | undefined => {
    if (matches(node.id)) return node;

    let children: TreeNode[] | undefined;
    for (const child of node.children) {
      if (!child.id) continue;
      const match = visit(child);
      if (match) (children ??= []).push(match);
    }
    return children && { ...node, children };
  };

  return visit(tree) ?? { ...tree, children: [] };
};
