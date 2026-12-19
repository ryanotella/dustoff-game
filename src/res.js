// Cell resolution: cells per world unit. Gameplay (positions, speeds, radii,
// the camera) is in world units; terrain and sprite masks are stored at RES
// cells per unit. 1 = classic chunky cells, 2 = half-size cells (default).
// Must be set before a Game is created, and match across multiplayer peers
// (the server dictates it in 'hello').
export let RES = 2;
export function setRes(r) { RES = r === 1 ? 1 : 2; }
