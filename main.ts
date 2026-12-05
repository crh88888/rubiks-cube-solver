// rubiks-cube-solver: a two-phase (Kociemba) solver that keeps searching for
// shorter solutions under a fixed node budget, written for make.fun's
// "Build the best Rubik's Cube solver, 6 December 2026" bounty.
//
// The contest cubes are shallow (16-18 move scrambles, par = scramble - 2),
// so the house baseline's first-solution-at-22 leaves most of the length
// points on the table. This solver enumerates phase-1 solutions by rising
// depth and, for each, asks phase 2 for the shortest completion that beats
// the best total so far; the first solution found is therefore already
// decent, and every later one is strictly shorter. All budgets count search
// nodes, never the clock, so two runs write identical bytes.
//
// Layout: cubie model + facelet parsing, coordinates, move tables, pruning
// tables (breadth-first at startup), the two searches, the driver, and the
// /input -> /output loop the harness expects.
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

// ------------------------------------------------------------------ cubies
// Corners URF UFL ULB UBR DFR DLF DBL DRB, edges UR UF UL UB DR DF DL DB
// FR FL BL BR (Kociemba's order, the order cube.txt's facelets name).
const CORNER_FACELET = [
  [8, 9, 20], [6, 18, 38], [0, 36, 47], [2, 45, 11],
  [29, 26, 15], [27, 44, 24], [33, 53, 42], [35, 17, 51],
];
const EDGE_FACELET = [
  [5, 10], [7, 19], [3, 37], [1, 46], [32, 16], [28, 25],
  [30, 43], [34, 52], [23, 12], [21, 41], [50, 39], [48, 14],
];
const CORNER_COLOR = ['URF', 'UFL', 'ULB', 'UBR', 'DFR', 'DLF', 'DBL', 'DRB'];
const EDGE_COLOR = ['UR', 'UF', 'UL', 'UB', 'DR', 'DF', 'DL', 'DB', 'FR', 'FL', 'BL', 'BR'];
const FACES = 'URFDLB';

// The six clockwise quarter turns as cubie permutations: applying move m to
// a cube replaces position i's cubie with the cubie named by m's table at i
// and adds m's orientation delta there.
const BASIC = [
  { cp: [3, 0, 1, 2, 4, 5, 6, 7], co: [0, 0, 0, 0, 0, 0, 0, 0], ep: [3, 0, 1, 2, 4, 5, 6, 7, 8, 9, 10, 11], eo: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0] }, // U
  { cp: [4, 1, 2, 0, 7, 5, 6, 3], co: [2, 0, 0, 1, 1, 0, 0, 2], ep: [8, 1, 2, 3, 11, 5, 6, 7, 4, 9, 10, 0], eo: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0] }, // R
  { cp: [1, 5, 2, 3, 0, 4, 6, 7], co: [1, 2, 0, 0, 2, 1, 0, 0], ep: [0, 9, 2, 3, 4, 8, 6, 7, 1, 5, 10, 11], eo: [0, 1, 0, 0, 0, 1, 0, 0, 1, 1, 0, 0] }, // F
  { cp: [0, 1, 2, 3, 5, 6, 7, 4], co: [0, 0, 0, 0, 0, 0, 0, 0], ep: [0, 1, 2, 3, 5, 6, 7, 4, 8, 9, 10, 11], eo: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0] }, // D
  { cp: [0, 2, 6, 3, 4, 1, 5, 7], co: [0, 1, 2, 0, 0, 2, 1, 0], ep: [0, 1, 10, 3, 4, 5, 9, 7, 8, 2, 6, 11], eo: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0] }, // L
  { cp: [0, 1, 3, 7, 4, 5, 2, 6], co: [0, 0, 1, 2, 0, 0, 2, 1], ep: [0, 1, 2, 11, 4, 5, 6, 10, 8, 9, 3, 7], eo: [0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 1, 1] }, // B
];
// All 18 moves: index = face * 3 + power (0 quarter, 1 half, 2 counter).
const MOVES = [];
for (let f = 0; f < 6; f++) {
  let cur = null;
  for (let p = 0; p < 3; p++) {
    cur = cur === null ? BASIC[f] : multiplyCubie(cur, BASIC[f]);
    MOVES.push(cur);
  }
}
function multiplyCubie(a, b) {
  const cp = new Array(8), co = new Array(8), ep = new Array(12), eo = new Array(12);
  for (let i = 0; i < 8; i++) { const s = b.cp[i]; cp[i] = a.cp[s]; co[i] = (a.co[s] + b.co[i]) % 3; }
  for (let i = 0; i < 12; i++) { const s = b.ep[i]; ep[i] = a.ep[s]; eo[i] = (a.eo[s] + b.eo[i]) % 2; }
  return { cp, co, ep, eo };
}
function solvedCubie() {
  return { cp: [0, 1, 2, 3, 4, 5, 6, 7], co: [0, 0, 0, 0, 0, 0, 0, 0], ep: [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11], eo: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0] };
}
function applyMove(c, m) {
  const mv = MOVES[m];
  const out = { cp: new Array(8), co: new Array(8), ep: new Array(12), eo: new Array(12) };
  for (let i = 0; i < 8; i++) { const s = mv.cp[i]; out.cp[i] = c.cp[s]; out.co[i] = (c.co[s] + mv.co[i]) % 3; }
  for (let i = 0; i < 12; i++) { const s = mv.ep[i]; out.ep[i] = c.ep[s]; out.eo[i] = (c.eo[s] + mv.eo[i]) % 2; }
  return out;
}
/** The cubie cube a 54-letter facelet string names, or null. */
function fromFacelets(s) {
  if (typeof s !== 'string' || !/^[URFDLB]{54}$/.test(s)) return null;
  const c = solvedCubie();
  for (let i = 0; i < 8; i++) {
    let ori = 0;
    while (ori < 3 && s[CORNER_FACELET[i][ori]] !== 'U' && s[CORNER_FACELET[i][ori]] !== 'D') ori++;
    if (ori === 3) return null;
    const want = s[CORNER_FACELET[i][ori]] + s[CORNER_FACELET[i][(ori + 1) % 3]] + s[CORNER_FACELET[i][(ori + 2) % 3]];
    const j = CORNER_COLOR.indexOf(want);
    if (j < 0) return null;
    c.cp[i] = j; c.co[i] = ori;
  }
  for (let i = 0; i < 12; i++) {
    const a = s[EDGE_FACELET[i][0]], b = s[EDGE_FACELET[i][1]];
    let j = EDGE_COLOR.indexOf(a + b), o = 0;
    if (j < 0) { j = EDGE_COLOR.indexOf(b + a); o = 1; }
    if (j < 0) return null;
    c.ep[i] = j; c.eo[i] = o;
  }
  return c;
}

// ------------------------------------------------------------- coordinates
// Phase 1: twist (corner orientation, 3^7), flip (edge orientation, 2^11),
// slice (which 4 of the 12 edge slots hold the middle-layer edges, C(12,4)).
// Phase 2: corner permutation (8!), edge permutation of the eight U/D edges
// (8!), slice permutation (order of the 4 slice edges in their slots, 4!).
const CNK = [];
for (let n = 0; n <= 12; n++) { CNK.push([]); for (let k = 0; k <= 12; k++) CNK[n].push(k === 0 ? 1 : n === 0 ? 0 : CNK[n - 1][k - 1] + CNK[n - 1][k]); }
const cnk = (n, k) => (k < 0 || k > n ? 0 : CNK[n][k]);

function getTwist(c) { let t = 0; for (let i = 0; i < 7; i++) t = t * 3 + c.co[i]; return t; }
function setTwist(c, t) {
  let sum = 0;
  for (let i = 6; i >= 0; i--) { c.co[i] = t % 3; sum += c.co[i]; t = (t / 3) | 0; }
  c.co[7] = (3 - (sum % 3)) % 3;
}
function getFlip(c) { let f = 0; for (let i = 0; i < 11; i++) f = f * 2 + c.eo[i]; return f; }
function setFlip(c, f) {
  let sum = 0;
  for (let i = 10; i >= 0; i--) { c.eo[i] = f % 2; sum += c.eo[i]; f = (f / 2) | 0; }
  c.eo[11] = (2 - (sum % 2)) % 2;
}
/** Rank of the set of slots holding slice edges (cubies 8..11): the
 *  combinatorial number system over their ascending slot positions. */
function getSlice(c) {
  let rank = 0, j = 0;
  for (let i = 0; i < 12; i++) if (c.ep[i] >= 8) { rank += cnk(i, j + 1); j++; }
  return rank;
}
function setSlice(c, rank) {
  // Greedy unranking of getSlice's formula, largest position first.
  const pos = [0, 0, 0, 0];
  let hi = 11;
  for (let j = 3; j >= 0; j--) {
    let p = hi;
    while (cnk(p, j + 1) > rank) p--;
    pos[j] = p; rank -= cnk(p, j + 1); hi = p - 1;
  }
  const inSlice = new Array(12).fill(false);
  for (const s of pos) inSlice[s] = true;
  let a = 0, b = 8;
  for (let i = 0; i < 12; i++) c.ep[i] = inSlice[i] ? b++ : a++;
}
/** Lehmer-code rank of the permutation in arr (values 0..n-1). */
function permRank(arr) {
  let r = 0;
  for (let i = 0; i < arr.length; i++) {
    let smaller = 0;
    for (let j = i + 1; j < arr.length; j++) if (arr[j] < arr[i]) smaller++;
    r = r * (arr.length - i) + smaller;
  }
  return r;
}
function permUnrank(rank, n) {
  const digits = new Array(n);
  for (let i = n - 1; i >= 0; i--) { digits[i] = rank % (n - i); rank = ((rank - digits[i]) / (n - i)) | 0; }
  const pool = Array.from({ length: n }, (_, i) => i);
  const out = new Array(n);
  for (let i = 0; i < n; i++) out[i] = pool.splice(digits[i], 1)[0];
  return out;
}
const getCornerPerm = (c) => permRank(c.cp);
function setCornerPerm(c, rank) { c.cp = permUnrank(rank, 8); }
const getEdgePerm = (c) => permRank(c.ep.slice(0, 8));
function setEdgePerm(c, rank) { const p = permUnrank(rank, 8); for (let i = 0; i < 8; i++) c.ep[i] = p[i]; }
/** Permutation of the slice cubies within slots 8..11, as a rank 0..23. */
function getSlicePerm(c) { return permRank(c.ep.slice(8, 12).map((v) => v - 8)); }
function setSlicePerm(c, rank) { const p = permUnrank(rank, 4); for (let i = 0; i < 4; i++) c.ep[8 + i] = p[i] + 8; }

// -------------------------------------------------------------- move tables
// table[coord * 18 + move], built by realising each coordinate on a cubie
// cube, turning it, and reading the coordinate back.
function buildMoveTable(size, set, get) {
  const table = new Int32Array(size * 18);
  const c = solvedCubie();
  for (let coord = 0; coord < size; coord++) {
    set(c, coord);
    for (let m = 0; m < 18; m++) table[coord * 18 + m] = get(applyMove(c, m));
  }
  return table;
}
let twistMove, flipMove, sliceMove, cornerPermMove, edgePermMove, slicePermMove;
let SLICE_SOLVED;
function buildMoveTables() {
  twistMove = buildMoveTable(2187, setTwist, getTwist);
  flipMove = buildMoveTable(2048, setFlip, getFlip);
  sliceMove = buildMoveTable(495, setSlice, getSlice);
  cornerPermMove = buildMoveTable(40320, setCornerPerm, getCornerPerm);
  edgePermMove = buildMoveTable(40320, setEdgePerm, getEdgePerm);
  slicePermMove = buildMoveTable(24, setSlicePerm, getSlicePerm);
  SLICE_SOLVED = getSlice(solvedCubie());
}

// ----------------------------------------------------------- pruning tables
// Distance-to-goal for pairs of coordinates, breadth-first from the goal.
// Phase 1 pairs each orientation coordinate with the slice coordinate;
// phase 2 pairs each permutation coordinate with the slice permutation.
// 255 marks unvisited during the fill; real distances are far below it.
const PHASE2_MOVES = [0, 1, 2, 9, 10, 11, 4, 7, 13, 16]; // U,U2,U',D,D2,D',R2,F2,L2,B2
function buildPruning(sizeA, sizeB, moveA, moveB, goalA, goalB, moves) {
  const table = new Uint8Array(sizeA * sizeB).fill(255);
  const start = goalA * sizeB + goalB;
  table[start] = 0;
  let frontier = [start];
  let dist = 0;
  while (frontier.length > 0) {
    dist++;
    const next = [];
    for (const state of frontier) {
      const a = (state / sizeB) | 0, b = state % sizeB;
      const baseA = a * 18, baseB = b * 18;
      for (const m of moves) {
        const ns = moveA[baseA + m] * sizeB + moveB[baseB + m];
        if (table[ns] === 255) { table[ns] = dist; next.push(ns); }
      }
    }
    frontier = next;
  }
  return table;
}
const ALL_MOVES = Array.from({ length: 18 }, (_, i) => i);
let pruneFlipSlice, pruneTwistSlice, pruneCornerSlicePerm, pruneEdgeSlicePerm;
function buildPruningTables() {
  pruneFlipSlice = buildPruning(2048, 495, flipMove, sliceMove, 0, SLICE_SOLVED, ALL_MOVES);
  pruneTwistSlice = buildPruning(2187, 495, twistMove, sliceMove, 0, SLICE_SOLVED, ALL_MOVES);
  pruneCornerSlicePerm = buildPruning(40320, 24, cornerPermMove, slicePermMove, 0, 0, PHASE2_MOVES);
  pruneEdgeSlicePerm = buildPruning(40320, 24, edgePermMove, slicePermMove, 0, 0, PHASE2_MOVES);
}
function initTables() { buildMoveTables(); buildPruningTables(); buildEffectTable(); }

// ---------------------------------------------------------------- searches
// Both searches are IDA*: depth-first with the pruning tables as the
// admissible heuristic, counting every visited node against one shared
// budget so the whole solve is a deterministic function of the cube.
let nodesLeft = 0;
let attemptLeft = 0; // per-phase-2-attempt sub-budget, same determinism
const path1 = new Int32Array(24); // phase-1 moves along the current path
const path2 = new Int32Array(24); // phase-2 moves along the current path

/** Move filter shared by both phases: no face twice in a row, and opposite
 *  faces only in increasing face order (opposite turns commute). */
function moveAllowed(face, lastFace) {
  if (face === lastFace) return false;
  if (lastFace >= 0 && face === (lastFace + 3) % 6 && face < lastFace) return false;
  return true;
}

/** Phase 2: complete a G1 cube (coords cp, ep, sp) within `bound` moves.
 *  Returns the solution length found, or -1. path2 holds the moves. */
function phase2Search(cp, ep, sp, depth, bound, lastFace) {
  if (nodesLeft <= 0 || attemptLeft <= 0) return -1;
  nodesLeft--; attemptLeft--;
  const h = Math.max(pruneCornerSlicePerm[cp * 24 + sp], pruneEdgeSlicePerm[ep * 24 + sp]);
  if (depth + h > bound) return -1;
  if (h === 0) return depth;
  for (const m of PHASE2_MOVES) {
    const face = (m / 3) | 0;
    if (!moveAllowed(face, lastFace)) continue;
    path2[depth] = m;
    const r = phase2Search(cornerPermMove[cp * 18 + m], edgePermMove[ep * 18 + m], slicePermMove[sp * 18 + m], depth + 1, bound, face);
    if (r >= 0) return r;
    if (nodesLeft <= 0 || attemptLeft <= 0) return -1;
  }
  return -1;
}
/** Shortest phase-2 completion of the G1 cubie cube `c`, capped at `cap`
 *  moves and at `attemptBudget` search nodes (a state that does not resolve
 *  within the sub-budget is skipped, not disproved). */
function phase2Solve(c, cap, attemptBudget) {
  attemptLeft = Math.min(nodesLeft, attemptBudget);
  const cp = getCornerPerm(c), ep = getEdgePerm(c), sp = getSlicePerm(c);
  const lb = Math.max(pruneCornerSlicePerm[cp * 24 + sp], pruneEdgeSlicePerm[ep * 24 + sp]);
  for (let bound = lb; bound <= cap; bound++) {
    const r = phase2Search(cp, ep, sp, 0, bound, -1);
    if (r >= 0) return { len: r, moves: Array.from(path2.slice(0, r)) };
    if (nodesLeft <= 0 || attemptLeft <= 0) return null;
  }
  return null;
}

/** Phase 1: enumerate every sequence of exactly `depth` moves taking the
 *  cube (twist, flip, slice) into G1, calling visit(cubieAfter, depth) for
 *  each; visit returns true to stop the enumeration early. */
function phase1Enum(twist, flip, slice, depth, bound, lastFace, baseCubie, visit) {
  if (nodesLeft <= 0) return true;
  nodesLeft--;
  const h = Math.max(pruneTwistSlice[twist * 495 + slice], pruneFlipSlice[flip * 495 + slice]);
  if (depth + h > bound) return false;
  if (h === 0) {
    // twist = flip = 0 and slice = SLICE_SOLVED: the cube is in G1. Only a
    // first arrival at exactly the target depth counts (a path through an
    // earlier G1 state is a detour phase 2 never needs), and G1 nodes are
    // not expanded further.
    if (depth !== bound) return false;
    let c = baseCubie;
    for (let i = 0; i < depth; i++) c = applyMove(c, path1[i]);
    return visit(c, depth);
  }
  for (let m = 0; m < 18; m++) {
    const face = (m / 3) | 0;
    if (!moveAllowed(face, lastFace)) continue;
    path1[depth] = m;
    const stop = phase1Enum(twistMove[twist * 18 + m], flipMove[flip * 18 + m], sliceMove[slice * 18 + m], depth + 1, bound, face, baseCubie, visit);
    if (stop) return true;
    if (nodesLeft <= 0) return true;
  }
  return false;
}

/** Merge adjacent turns of one face (a quarter + a half = a counter, two
 *  quarters = a half, a turn + its inverse = nothing). Always sound: the
 *  merged sequence turns the cube exactly as the original did. */
function mergeMoves(moves) {
  const out = [];
  for (const m of moves) {
    const face = (m / 3) | 0, power = m % 3; // quarter turns clockwise = power + 1
    const last = out[out.length - 1];
    if (last !== undefined && ((last / 3) | 0) === face) {
      const total = ((last % 3) + 1 + power + 1) % 4;
      out.pop();
      if (total !== 0) out.push(face * 3 + total - 1);
    } else out.push(m);
  }
  return out;
}

/** Solve one cubie cube with the two-phase search. Deterministic:
 *  `budget` counts search nodes; `capTotal` is the longest total worth
 *  returning (a caller that already holds a solution passes best - 1). */
function solveTwoPhase(cubie, budget, capTotal) {
  nodesLeft = budget;
  const twist = getTwist(cubie), flip = getFlip(cubie), slice = getSlice(cubie);
  const lb1 = Math.max(pruneTwistSlice[twist * 495 + slice], pruneFlipSlice[flip * 495 + slice]);
  let best = null; // merged move list
  // Phase-1 depths rise from the lower bound; every G1 state reached asks
  // phase 2 for a completion shorter than the best total so far.
  for (let d1 = lb1; d1 <= 21; d1++) {
    if (best !== null && d1 >= best.length) break;
    let stopAll = false;
    phase1Enum(twist, flip, slice, 0, d1, -1, cubie, (g1, d) => {
      const cap = (best === null ? capTotal : best.length - 1) - d;
      if (cap < 0) return true;
      const sol2 = phase2Solve(g1, cap, best === null ? 1000000 : 300000);
      if (sol2 !== null) {
        const merged = mergeMoves([...Array.from(path1.slice(0, d)), ...sol2.moves]);
        if (best === null || merged.length < best.length) best = merged;
        if (best.length <= d1) stopAll = true; // cannot improve at this depth
      }
      return nodesLeft <= 0 || stopAll;
    });
    if (nodesLeft <= 0 || stopAll) break;
  }
  return best;
}

// ------------------------------------------------------- views of the cube
// The two-phase search is tied to the U/D axis: it treats U and D turns as
// free and the slice between them as special. Turning the whole cube so a
// different axis pair plays U/D gives the search a genuinely different
// decomposition of the same position, and the best of the three views is
// often a move or two shorter than any one alone. A view is built by
// rotating the facelet string in space (each sticker's 3D position and
// normal turn with it) and then relabelling colours by where the centres
// landed, which yields an ordinary cube whose solution maps back by
// renaming each move's face through the inverse relabelling.
const FACE_GEO = {
  U: { n: [0, 1, 0], at: (r, c) => [c - 1, 1, r - 1] },
  R: { n: [1, 0, 0], at: (r, c) => [1, 1 - r, 1 - c] },
  F: { n: [0, 0, 1], at: (r, c) => [c - 1, 1 - r, 1] },
  D: { n: [0, -1, 0], at: (r, c) => [c - 1, -1, 1 - r] },
  L: { n: [-1, 0, 0], at: (r, c) => [-1, 1 - r, c - 1] },
  B: { n: [0, 0, -1], at: (r, c) => [1 - c, 1 - r, -1] },
};
const GEO = [];
for (const f of FACES) for (let r = 0; r < 3; r++) for (let c = 0; c < 3; c++) GEO.push({ p: FACE_GEO[f].at(r, c), n: FACE_GEO[f].n });
const GEO_LOOKUP = new Map(GEO.map((g, i) => [g.p.join(',') + '|' + g.n.join(','), i]));
function rotateFacelets(s, rot) {
  const out = new Array(54);
  for (let i = 0; i < 54; i++) {
    const rp = rot(GEO[i].p), rn = rot(GEO[i].n);
    out[GEO_LOOKUP.get(rp.join(',') + '|' + rn.join(','))] = s[i];
  }
  return out.join('');
}
/** Rotate + relabel; returns the view's facelet string and the map taking a
 *  view-frame face letter back to the original frame. */
function makeView(s, rot) {
  if (rot === null) {
    const id = {};
    for (const f of FACES) id[f] = f;
    return { facelets: s, back: id };
  }
  const r = rotateFacelets(s, rot);
  const phi = {}; // original colour -> the slot its centre landed in
  for (let f = 0; f < 6; f++) phi[r[9 * f + 4]] = FACES[f];
  const facelets = [...r].map((ch) => phi[ch]).join('');
  const back = {};
  for (const k of Object.keys(phi)) back[phi[k]] = k;
  return { facelets, back };
}
const ROT_X = (v) => [v[0], -v[2], v[1]]; // U axis becomes the F/B axis
const ROT_Z = (v) => [-v[1], v[0], v[2]]; // U axis becomes the L/R axis
function remapMoves(moves, back) {
  return moves.map((m) => FACES.indexOf(back[FACES[(m / 3) | 0]]) * 3 + (m % 3));
}
/** The inverse position: solving it and reversing/inverting its solution
 *  solves the original, through a different two-phase decomposition. */
function inverseCubie(c) {
  const inv = solvedCubie();
  for (let i = 0; i < 8; i++) { inv.cp[c.cp[i]] = i; inv.co[c.cp[i]] = (3 - c.co[i]) % 3; }
  for (let i = 0; i < 12; i++) { inv.ep[c.ep[i]] = i; inv.eo[c.ep[i]] = c.eo[i]; }
  return inv;
}
const invertMove = (m) => ((m / 3) | 0) * 3 + (2 - (m % 3));

/** Solve one facelet string: the best over the three axis views, plus the
 *  inverse position when the views leave length on the table. */
function solve(facelets, budget) {
  // Six decompositions of the same position: the cube and its inverse,
  // each under the three choices of U/D axis. Budget shares are fixed, so
  // the whole solve stays a deterministic function of the cube.
  const configs = [
    { inv: false, rot: null, share: 0.22 },
    { inv: false, rot: ROT_X, share: 0.19 },
    { inv: false, rot: ROT_Z, share: 0.19 },
    { inv: true, rot: null, share: 0.14 },
    { inv: true, rot: ROT_X, share: 0.13 },
    { inv: true, rot: ROT_Z, share: 0.13 },
  ];
  let best = null;
  for (const cfg of configs) {
    if (best !== null && best.length <= 14) break; // at the floor of par
    const view = makeView(facelets, cfg.rot);
    let cubie = fromFacelets(view.facelets);
    if (cubie === null) continue;
    if (cfg.inv) cubie = inverseCubie(cubie);
    const got = solveTwoPhase(cubie, Math.floor(budget * cfg.share), best === null ? 22 : best.length - 1);
    if (got !== null) {
      const inView = cfg.inv ? got.slice().reverse().map(invertMove) : got;
      const mapped = polish(remapMoves(inView, view.back));
      if (best === null || mapped.length < best.length) best = mapped;
    }
  }
  return best;
}

// ------------------------------------------------------------- polishing
// Any contiguous window of a solution can be replaced by a shorter
// sequence with the same net effect. A table of every sequence up to five
// moves (built once, shortest first) keyed by its effect on the solved
// cube makes the replacement a lookup; windows of any size are tried, and
// the scan repeats until nothing improves. Purely a length shave: the
// replaced window turns the cube exactly as the original did.
const effectKey = (c) => String.fromCharCode(...c.cp, ...c.co.map((v) => v + 8), ...c.ep.map((v) => v + 16), ...c.eo.map((v) => v + 32));
let effectTable = null;
function buildEffectTable() {
  effectTable = new Map();
  const seq = [];
  const walk = (cubie, depth, target, lastFace) => {
    if (depth === target) {
      const key = effectKey(cubie);
      if (!effectTable.has(key)) effectTable.set(key, seq.slice());
      return;
    }
    for (let m = 0; m < 18; m++) {
      const face = (m / 3) | 0;
      if (!moveAllowed(face, lastFace)) continue;
      seq.push(m);
      walk(applyMove(cubie, m), depth + 1, target, face);
      seq.pop();
    }
  };
  for (let len = 1; len <= 5; len++) walk(solvedCubie(), 0, len, -1);
}
function polish(moves) {
  let cur = mergeMoves(moves);
  let improved = true;
  while (improved) {
    improved = false;
    outer:
    for (let w = cur.length; w >= 2; w--) {
      for (let s = 0; s + w <= cur.length; s++) {
        let c = solvedCubie();
        for (let i = s; i < s + w; i++) c = applyMove(c, cur[i]);
        const shorter = effectTable.get(effectKey(c));
        if (shorter !== undefined && shorter.length < w) {
          cur = mergeMoves([...cur.slice(0, s), ...shorter, ...cur.slice(s + w)]);
          improved = true;
          break outer;
        }
      }
    }
  }
  return cur;
}

// -------------------------------------------------------------------- main
const moveName = (m) => FACES[(m / 3) | 0] + ['', '2', "'"][m % 3];
// Search nodes per cube: a deterministic budget (never the clock), sized so
// ten cubes plus table building stay inside the set's 60-second wall.
const NODE_BUDGET = 32000000;

const I = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const O = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
initTables();
for (const id of readdirSync(I).sort()) {
  const facelets = readFileSync(join(I, id, 'cube.txt'), 'utf8').trim();
  if (fromFacelets(facelets) === null) throw new Error(`${id}/cube.txt names no cube`);
  const moves = solve(facelets, NODE_BUDGET) ?? [];
  mkdirSync(join(O, id), { recursive: true });
  writeFileSync(join(O, id, 'solution.txt'), moves.map(moveName).join(' ') + '\n');
}
