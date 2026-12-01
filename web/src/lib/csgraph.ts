// SPDX-License-Identifier: AGPL-3.0-only
// Part of Lumina-Web, a web port of Lumina-Layers (Lumina Studio) — https://github.com/lumina-layer-studio/Lumina-Layers

/**
 * scipy.sparse.csgraph.connected_components(graph, directed=False), where graph is built from the edges
 * first[i] - second[i] between n vertices. As in SciPy 1.18.1, components are numbered from 0 in the
 * order of their smallest vertex. Edge weights do not matter: csr_matrix adds up repeated edges, but
 * keeps them even when their uint8 sum wraps to 0.
 */
export function connectedComponents(
  n: number,
  first: ArrayLike<number>,
  second: ArrayLike<number>,
): { count: number; labels: Int32Array } {
  if (first.length !== second.length) throw new Error('edges must have two ends');
  // Union-find with parent[v] <= v, so each root is its component's smallest vertex.
  const parent = new Int32Array(n);
  for (let v = 0; v < n; v++) parent[v] = v;
  const find = (v: number): number => {
    while (parent[v] !== v) {
      parent[v] = parent[parent[v]];
      v = parent[v];
    }
    return v;
  };
  for (let i = 0; i < first.length; i++) {
    if (!(first[i] >= 0 && first[i] < n && second[i] >= 0 && second[i] < n)) throw new Error('edge outside the graph');
    const a = find(first[i]);
    const b = find(second[i]);
    if (a < b) parent[b] = a;
    else parent[a] = b;
  }
  // Smaller vertices already have their label.
  let count = 0;
  for (let v = 0; v < n; v++) parent[v] = parent[v] === v ? count++ : parent[parent[v]];
  return { count, labels: parent };
}
