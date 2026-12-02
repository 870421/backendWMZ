const METRES_PER_DEGREE = 111_195;
const GRID_M = 8;
const CLOSE_M = 5;
const MIN_SHARED = 0.97;
const MAX_UNSHARED_M = 35;
const SAME_PATH_LATERAL_M = 2.5;
const ZARAGOZA_LONGITUDE_SCALE = 83_100;

const signature = ({ coordinates }) =>
  JSON.stringify(coordinates.map((point) => point.map((value) => Math.round(value * 1e6))));
const cell = (x, y) => `${x},${y}`;

function describeGeometry({ coordinates }) {
  const points = coordinates.map(([x, y]) => [x * ZARAGOZA_LONGITUDE_SCALE, y * METRES_PER_DEGREE]);
  const grid = new Map();
  const samples = [];
  let length = 0;
  for (let index = 1; index < points.length; index += 1) {
    const [x0, y0] = points[index - 1];
    const [x1, y1] = points[index];
    const dx = x1 - x0;
    const dy = y1 - y0;
    const size = Math.hypot(dx, dy);
    length += size;
    const count = Math.ceil(size / 5);
    for (let part = 0; part < count; part += 1) {
      const ratio = (part + 0.5) / count;
      const x = x0 + ratio * dx;
      const y = y0 + ratio * dy;
      const sample = { x, y, ux: dx / size, uy: dy / size, length: size / count };
      const key = cell(Math.floor(x / GRID_M), Math.floor(y / GRID_M));
      if (!grid.has(key)) grid.set(key, []);
      grid.get(key).push(sample);
      samples.push(sample);
    }
  }
  return { grid, samples, length };
}

function nearSample(sample, grid, lateralM = CLOSE_M) {
  const x = Math.floor(sample.x / GRID_M);
  const y = Math.floor(sample.y / GRID_M);
  for (let i = x - 1; i <= x + 1; i += 1) {
    for (let j = y - 1; j <= y + 1; j += 1) {
      const close = grid.get(cell(i, j))?.some((other) => {
        const dx = sample.x - other.x;
        const dy = sample.y - other.y;
        return (
          sample.ux * other.ux + sample.uy * other.uy > 0.8 &&
          dx ** 2 + dy ** 2 <= CLOSE_M ** 2 &&
          Math.abs(dx * other.uy - dy * other.ux) <= lateralM
        );
      });
      if (close) return true;
    }
  }
  return false;
}

function sharesMostOfRoute(left, right) {
  if (!left.length || !right.length) return false;
  const shared = left.samples.reduce(
    (sum, point) => sum + (nearSample(point, right.grid, SAME_PATH_LATERAL_M) ? point.length : 0),
    0
  );
  // Keep short yet meaningful detours on long routes. This is intentionally conservative.
  return shared >= left.length * MIN_SHARED && left.length - shared <= MAX_UNSHARED_M;
}

function createCandidateSet() {
  const exactSignatures = new Set();
  const entries = [];
  function add(route) {
    if (!route.geometry?.coordinates?.length) return false;
    const exact = signature(route.geometry);
    if (exactSignatures.has(exact)) return false;
    exactSignatures.add(exact);
    const description = describeGeometry(route.geometry);
    if (
      entries.some(
        (entry) => sharesMostOfRoute(description, entry) && sharesMostOfRoute(entry, description)
      )
    )
      return false;
    entries.push(description);
    return true;
  }
  return { add };
}

function hasBacktracking(geometry) {
  const { grid, samples } = describeGeometry(geometry);
  const returningM = samples.reduce((sum, point) => {
    const reverse = { ...point, ux: -point.ux, uy: -point.uy };
    return sum + (nearSample(reverse, grid) ? point.length : 0);
  }, 0);
  return returningM > 60;
}

module.exports = { createCandidateSet, hasBacktracking, signature };
