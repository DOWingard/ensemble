// Effects for 3D scenes, re-exported from the lower-level 3D library under one documented path.
// All are closed-form functions of time, so any frame renders on its own.

/**
 * Instanced camera-facing particles in one draw call. `kind: 'smoke'` = soft depth-sorted discs
 * (dust, smoke); `kind: 'glow'` = additive light (sparks, flashes), optionally stretched along
 * velocity. Build `Particle`s once, evaluate them each frame with `evalParticle(p, seconds)` and
 * pass the non-null results as `instances`.
 */
export {Billboards, evalParticle, type Instance, type Particle} from './lib/Billboards';

/**
 * Deterministic rigid debris: `gridChunks` cuts a box into chunks, `solveChunks` solves each
 * chunk's whole flight (rest → optional rigid group → ballistic with spin → landed) once,
 * `chunkAt(chunk, seconds)` places it on any frame, `landings` lists impacts for dust bursts.
 */
export {GRAVITY, chunkAt, gridChunks, landings, solveChunks, type ChunkSpec, type RigidGroup, type SolvedChunk} from './lib/debris';

/** Seeded random numbers (never Math.random in a scene): `mulberry32(seed)`, `range`, `unitVector`. */
export {mulberry32, range, unitVector, type Rng} from './lib/rng';

/**
 * Pure time helpers: vector maths, Hermite paths through timed keys (`pathAt`, `velocityAt`),
 * smoothed scalar keys (`scalarAt`), `pulse` (decaying flash) and `windowed` (rise, hold, fall).
 */
export {pathAt, velocityAt, scalarAt, pulse, windowed, smoothstep, type PathKey, type V3} from './lib/timeline';
