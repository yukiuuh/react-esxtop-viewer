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

// eslint-disable-next-line @typescript-eslint/no-unused-vars
const deepCopy = (node: TreeNode): TreeNode => {
  return {
    id: node.id,
    field_index: node.field_index,
    children: (node.children || []).map((x) => deepCopy(x)),
    path: node.path,
  };
};

const filterTree = (tree: TreeNode, filterString?: string): TreeNode => {
  const MIN_FILTER_STRING = 2;
  const isCaseInsensitive = filterString?.toLowerCase() == filterString;
  const nodeMatches = (node: TreeNode): boolean => {
    if (!filterString || filterString.length <= MIN_FILTER_STRING) {
      return true;
    }

    return isCaseInsensitive
      ? node.id.toLowerCase().includes(filterString)
      : node.id.includes(filterString);
  };

  if (!filterString || filterString.length <= MIN_FILTER_STRING || nodeMatches(tree)) {
    return tree;
  }
  const filteredNode: TreeNode = {
    id: tree.id,
    field_index: tree.field_index,
    children: [],
    path: tree.path,
  };

  if (tree.children) {
    for (const child of tree.children) {
      const filteredChild = filterTree(child, filterString);
      if (
        filteredChild.id.length > 0 &&
        (filteredChild.children.length > 0 || nodeMatches(filteredChild))
      ) {
        filteredNode.children.push(filteredChild);
      }
    }
  }

  return filteredNode;
};

export { filterTree };
