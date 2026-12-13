import { registerIndexedTreeFilter, type TreeNode } from "../TreeNode";

const literalParentheses =
  /Average Packet Size|Link Speed|Memory Overcommit|Cpu Load|Effective Min/;
const splitOnFirstColon = new Set([
  "Virtual Disk",
  "Network Port",
  "Interrupt Cookie",
  "Physical Disk",
]);

// Split only the first opening parenthesis, and strip the first run of
// closing parentheses from each side, including for malformed field names.
const splitParentheses = (part: string): string[] => {
  if (literalParentheses.test(part)) return [part];
  const open = part.indexOf("(");
  if (open <= 0) return [part.replace(/\)+/, "")];
  return [part.slice(0, open).replace(/\)+/, ""), part.slice(open + 1).replace(/\)+/, "")];
};

export interface EsxtopTreeIndex {
  readonly ids: readonly string[];
  readonly nodeIdStringIndexes: Uint32Array<ArrayBuffer>;
  readonly nodeFieldIndexes: Int32Array<ArrayBuffer>;
  readonly nodeParentIndexes: Int32Array<ArrayBuffer>;
}

// Node numbers follow first encounter order. Parents always precede their
// children, so the receiver can construct paths and attach children in one pass.
export const buildEsxtopTreeIndex = (
  fields: readonly string[],
  onProgress?: (percent: number) => void,
): EsxtopTreeIndex & { fieldParts: Uint32Array<ArrayBuffer> } => {
  const ids = ["root"];
  const idIndexes = new Map([["root", 0]]);
  // Keep the exact field name as two string-table references. The tree's
  // labels alone cannot reproduce parentheses, escaped names or duplicates.
  const fieldParts = new Uint32Array(fields.length * 2);
  const intern = (value: string) => {
    const known = idIndexes.get(value);
    if (known !== undefined) return known;
    const index = ids.length;
    idIndexes.set(value, index);
    ids.push(value);
    return index;
  };
  const nodeIds = [0];
  const fieldIndexes = [-1];
  const parents = [-1];
  // Store node numbers in one open-addressed table. The flat tree already
  // holds both halves of each (parent, id) key. Zero is reserved for root.
  let children = new Uint32Array(2 ** Math.ceil(Math.log2(Math.max(16, fields.length * 2))));
  const locate = (parent: number, id: number) => {
    const mask = children.length - 1;
    let slot = (Math.imul(parent, 0x9e3779b1) ^ Math.imul(id, 0x85ebca77)) & mask;
    while (children[slot]) {
      const n = children[slot] as number;
      if (parents[n] === parent && nodeIds[n] === id) break;
      slot = (slot + 1) & mask;
    }
    return slot;
  };
  const partsCache = new Map<string, string[]>();
  const split = (raw: string) => {
    let tokens = partsCache.get(raw);
    if (!tokens) {
      tokens = splitParentheses(raw);
      partsCache.set(raw, tokens);
    }
    return tokens;
  };
  const step = Math.max(100, Math.ceil(fields.length / 100));

  const child = (parent: number, id: number, fieldIndex: number): number => {
    let slot = locate(parent, id);
    if (children[slot]) return children[slot] as number;
    const index = parents.length;
    if (index * 4 > children.length * 3) {
      children = new Uint32Array(children.length * 2);
      for (let i = 1; i < index; i++) {
        children[locate(parents[i] as number, nodeIds[i] as number)] = i;
      }
      slot = locate(parent, id);
    }
    children[slot] = index;
    nodeIds.push(id);
    fieldIndexes.push(fieldIndex);
    parents.push(parent);
    return index;
  };

  const append = (
    parent: number,
    parts: readonly string[],
    category: string | undefined,
    fieldIndex: number,
  ): number => {
    const vcpu = category === "Vcpu";
    const device = category !== undefined && splitOnFirstColon.has(category);
    let position = 0;
    for (const token of parts) {
      let id = token;
      if (vcpu || device) {
        const first = token.indexOf(":");
        if (vcpu && first >= 0) {
          // The original split produces an empty parent for a single colon.
          const second = token.indexOf(":", first + 1);
          parent = child(parent, intern(token.substring(0, second)), -1);
          id = token.substring(second + 1);
        } else if (device && first > 0) {
          parent = child(parent, intern(token.slice(0, first)), -1);
          id = token.slice(first + 1);
        }
      }
      parent = child(parent, intern(id), ++position === parts.length ? fieldIndex : -1);
    }
    return parent;
  };

  // Most counter names are already a single node, with an ID in the field table.
  const appendName = (
    parent: number,
    category: string,
    name: string,
    nameId: number,
    index: number,
  ) => {
    if (/[():]/.test(name)) append(parent, split(name), category, index);
    else child(parent, nameId, index);
  };

  // A run of adjacent counters usually belongs to the same entity. Cache
  // its parent only when the category is fully determined by the prefix.
  let previous: { prefix: string; prefixId: number; parent: number; category: string } | undefined;
  for (let index = 0; index < fields.length; index++) {
    if (onProgress && (index % step === 0 || index === fields.length - 1)) {
      onProgress(((index + 1) / fields.length) * 100);
    }
    const field = fields[index] ?? "";

    const separator = field.lastIndexOf("\\");
    const prefix = field.slice(0, separator + 1);
    const name = field.slice(separator + 1);
    const prefixId = previous?.prefix === prefix ? previous.prefixId : intern(prefix);
    fieldParts[2 * index] = prefixId;
    const nameId = intern(name);
    fieldParts[2 * index + 1] = nameId;
    if (!field || index === 0) continue;
    if (name && previous?.prefix === prefix) {
      appendName(previous.parent, previous.category, name, nameId, index);
      continue;
    }

    const parts: string[] = [];
    for (const part of prefix.split("\\")) {
      if (part) parts.push(...split(part));
    }
    const category = parts[1];
    if (name && category !== undefined) {
      const parent = append(0, parts, category, -1);
      previous = { prefix, prefixId, parent, category };
      appendName(parent, category, name, nameId, index);
    } else {
      if (name) parts.push(...split(name));
      append(0, parts, parts[1], index);
    }
  }
  return {
    ids,
    fieldParts,
    nodeIdStringIndexes: new Uint32Array(nodeIds),
    nodeFieldIndexes: new Int32Array(fieldIndexes),
    nodeParentIndexes: new Int32Array(parents),
  };
};

export const materializeFieldNames = (
  ids: readonly string[],
  parts: Uint32Array,
  count: number,
): string[] => {
  if (parts.length !== count * 2) throw new Error("Parser worker returned an invalid field count");
  const fields: string[] = [];
  fields.length = count;
  for (let i = 0; i < count; i++) {
    const prefix = ids[parts[i * 2] as number];
    const name = ids[parts[i * 2 + 1] as number];
    if (prefix === undefined || name === undefined) {
      throw new Error("Parser worker returned an invalid field name index");
    }
    fields[i] = prefix + name;
  }
  return fields;
};

export const materializeEsxtopTree = (
  tree: EsxtopTreeIndex,
  fieldCount: number,
  signal?: AbortSignal,
): TreeNode => {
  const { ids, nodeIdStringIndexes, nodeFieldIndexes, nodeParentIndexes } = tree;
  const size = nodeFieldIndexes.length;
  if (
    !size ||
    nodeIdStringIndexes.length !== size ||
    nodeParentIndexes.length !== size ||
    nodeParentIndexes[0] !== -1 ||
    nodeFieldIndexes[0] !== -1 ||
    nodeIdStringIndexes[0] !== 0 ||
    ids[0] !== "root"
  ) {
    throw new Error("Parser worker returned a flat schema without a valid root");
  }

  // Validate even unopened branches now. Inserting siblings from the end
  // preserves encounter order. Node zero is the root, never a child.
  const firstChild = new Uint32Array(size);
  const nextSibling = new Uint32Array(size);
  for (let index = size - 1; index > 0; index--) {
    if (signal?.aborted) throw new Error("Parser schema decoding was aborted");
    const idIndex = nodeIdStringIndexes[index];
    const id = idIndex === undefined ? undefined : ids[idIndex];
    const fieldIndex = nodeFieldIndexes[index];
    const parentIndex = nodeParentIndexes[index];
    if (
      id === undefined ||
      fieldIndex === undefined ||
      (fieldIndex !== -1 && (fieldIndex < 0 || fieldIndex >= fieldCount)) ||
      parentIndex === undefined ||
      parentIndex < 0 ||
      parentIndex >= index
    ) {
      throw new Error("Parser worker returned a flat schema with invalid node metadata");
    }
    nextSibling[index] = firstChild[parentIndex] as number;
    firstChild[parentIndex] = index;
  }

  // Most of a wide capture may never be visited. Keep the flat indexes
  // and create only the immediate children of each requested branch.
  const nodes: TreeNode[] = [];
  nodes.length = size;
  const ancestor = 1;
  const directMatch = 2;
  const childrenOf = (index: number, path: string, keep?: Uint8Array): TreeNode[] => {
    const children: TreeNode[] = [];
    for (let c = firstChild[index]; c; c = nextSibling[c]) {
      if (keep && !keep[c]) continue;
      const name = ids[nodeIdStringIndexes[c] as number] as string;
      children.push(node(c, index ? `${path} > ${name}` : name, keep));
    }
    return children;
  };
  const node = (index: number, path: string, keep?: Uint8Array): TreeNode => {
    const id = ids[nodeIdStringIndexes[index] as number] as string;
    const field_index = nodeFieldIndexes[index] as number;
    // Only ancestors need a filtered copy. A direct match shares its
    // original subtree, even if we reach it first through a search.
    if (keep && keep[index] !== directMatch) {
      return { id, field_index, children: childrenOf(index, path, keep), path };
    }
    const cached = nodes[index];
    if (cached) return cached;
    if (!firstChild[index]) return (nodes[index] = { id, field_index, children: [], path });
    let children: TreeNode[] | undefined;
    return (nodes[index] = {
      id,
      field_index,
      get children() {
        return (children ??= childrenOf(index, path));
      },
      path,
    });
  };
  const root = node(0, "");
  registerIndexedTreeFilter(root, (matches) => {
    if (matches(root.id)) return root;
    // Test each distinct name once. Propagate matches up the flat index
    // before opening branches so a search needn't instantiate the entire tree.
    const matched = ids.map(matches);
    const keep = new Uint8Array(size);
    for (let i = size - 1; i > 0; i--) {
      const id = nodeIdStringIndexes[i] as number;
      if (!ids[id]) keep[i] = 0;
      else if (matched[id]) keep[i] = directMatch;
      if (keep[i]) keep[nodeParentIndexes[i] as number] = ancestor;
    }
    return node(0, "", keep);
  });
  return root;
};

export const computeEsxtopFieldTree = (
  fields: readonly string[],
  onProgress?: (percent: number) => void,
): TreeNode => materializeEsxtopTree(buildEsxtopTreeIndex(fields, onProgress), fields.length);
