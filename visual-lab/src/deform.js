import { MeshSimple } from "pixi.js";
// 7x9 lattice: top vertices pinned; lower vertices receive progressively more inertia.
export function cloth(texture, height, anchorX = 0.8, anchorY = 0.05) {
  const w = (height * texture.width) / texture.height,
    h = height,
    cols = 7,
    rows = 9,
    vertices = [],
    uvs = [],
    indices = [],
    weights = [];
  for (let y = 0; y < rows; y++)
    for (let x = 0; x < cols; x++) {
      const u = x / (cols - 1),
        v = y / (rows - 1);
      vertices.push((u - anchorX) * w, (v - anchorY) * h);
      uvs.push(u, v);
      weights.push(v * v);
    }
  for (let y = 0; y < rows - 1; y++)
    for (let x = 0; x < cols - 1; x++) {
      const i = y * cols + x;
      indices.push(i, i + 1, i + cols, i + 1, i + cols + 1, i + cols);
    }
  const mesh = new MeshSimple({
    texture,
    vertices: new Float32Array(vertices),
    uvs: new Float32Array(uvs),
    indices: new Uint32Array(indices),
  });
  mesh.base = new Float32Array(vertices);
  mesh.weights = weights;
  mesh.edits = {};
  mesh.grid = { cols, rows, w, h };
  return mesh;
}
export function deform(mesh, t, impulse, strength = 1) {
  const { rows, cols } = mesh.grid;
  for (let i = 0; i < mesh.weights.length; i++) {
    const v = Math.floor(i / cols) / (rows - 1),
      u = (i % cols) / (cols - 1),
      weight = mesh.weights[i],
      edit = mesh.edits[i] || [0, 0];
    mesh.vertices[i * 2] =
      mesh.base[i * 2] +
      edit[0] +
      weight * (Math.sin(t * 3.2 - v * 5 + u) * 6 + impulse * 38) * strength;
    mesh.vertices[i * 2 + 1] =
      mesh.base[i * 2 + 1] +
      edit[1] +
      weight * Math.sin(t * 3.2 - v * 5 + u + 1) * 3 * strength;
  }
  mesh.geometry.getBuffer("aPosition").update();
}
