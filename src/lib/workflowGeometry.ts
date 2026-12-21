/** A tiny graph portrait: node positions and the edges between them, drawn in
 *  a 16×16 viewBox. Four constellations grow denser with the node count. */
export type WorkflowGeometry = {
  nodes: [number, number][];
  edges: [number, number][];
};

const TINY: WorkflowGeometry = {
  nodes: [[3.4, 4.4], [12.2, 6.6], [6.4, 12.4]],
  edges: [[0, 1], [1, 2], [0, 2]],
};
const SMALL: WorkflowGeometry = {
  nodes: [[3.2, 3.2], [12, 4], [5, 9], [12.4, 12.4]],
  edges: [[0, 1], [1, 3], [0, 2], [2, 3]],
};
const MEDIUM: WorkflowGeometry = {
  nodes: [[3, 4], [11.6, 2.6], [6.4, 8.6], [13.4, 9.6], [4.4, 13]],
  edges: [[0, 1], [1, 2], [2, 3], [0, 2], [2, 4]],
};
const DENSE: WorkflowGeometry = {
  nodes: [[3, 3.6], [11, 2], [7, 7.6], [13.6, 7.4], [4, 11.6], [11, 13.6]],
  edges: [[0, 1], [1, 2], [2, 0], [2, 3], [2, 4], [4, 5], [3, 5]],
};

export function workflowGeometry(nodes: number): WorkflowGeometry {
  if (nodes <= 8) return TINY;
  if (nodes <= 22) return SMALL;
  if (nodes <= 45) return MEDIUM;
  return DENSE;
}
