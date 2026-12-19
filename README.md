<div align="center">

# DUSTOFF

**Fly out, break them out, bring them home.**

An infinite side-scrolling rescue-helicopter game on fully destructible terrain.
Vanilla JavaScript and raw WebGL2, with no build step and no engine.

### [▶ Play in your browser](https://d2jx8g0tm7lyfg.cloudfront.net)

<sub>Solo only. Multiplayer is experimental and switched off for now.</sub>

<br>

<img src="docs/screenshots/prison-breakout.png" alt="Shooting open a prison while a tank closes in" width="800">

</div>

## The game

Civilians are held in brick prisons and underground hatches across an endless, procedurally generated front. Shoot the walls open, set down close enough for them to climb aboard, and get them back to a base before the tanks, drones and flak bring you down. The further you fly from home, the harder it gets.

Every rescue makes your bases stronger. Civilians shelter in the hangar, and some volunteer as engineers who build artillery to cover the pad and fill in the craters the enemy leaves behind.

## Features

- **Destructible everything.** Terrain is simulated cell by cell. Shells dig craters, overhangs crumble, brick walls collapse once their support is shot away, and steel takes a beating before it gives.
- **Physical flying.** Thrust falls off with air density, so climbing high is slow and sluggish while low flying is fast. The ground cushions a hover.
- **Bases that grow.** Rescued civilians become engineers who build and repair two artillery guns per base. The guns plot their own firing arcs and hold fire when civilians are in the way.
- **Paradrops.** Drop passengers over a base without landing. Watch out for your rotor and enemy fire while they're under canopy.
- **Crashes with weight.** A downed chopper falls in flames, craters the ground and leaves a burning wreck that smokes for minutes.
- **3D procedural audio.** All sound is synthesised in WebAudio, with HRTF positioning, air absorption and speed-of-sound delay.
- **Multiplayer (experimental).** A small Node relay shares one world, with terrain edits and enemy simulation split between players. Switched off by default.

<table>
  <tr>
    <td><img src="docs/screenshots/base-artillery.png" alt="A base with both artillery guns online while the chopper repairs on the pad"></td>
    <td><img src="docs/screenshots/parachute-drop.png" alt="Parachuting rescued civilians onto a base pad in hilly terrain"></td>
  </tr>
  <tr>
    <td align="center"><sub>Engineers have the base guns online while the chopper repairs on the pad</sub></td>
    <td align="center"><sub>Paradropping rescued civilians onto a base in hilly terrain</sub></td>
  </tr>
  <tr>
    <td><img src="docs/screenshots/helicopter-down.png" alt="A shot-down helicopter falling in flames"></td>
    <td><img src="docs/screenshots/strafing.png" alt="Strafing the ground near a prison on the way out from base"></td>
  </tr>
  <tr>
    <td align="center"><sub>Shot down: the wreck falls burning until it hits the ground</sub></td>
    <td align="center"><sub>Heading out from base toward the first prison</sub></td>
  </tr>
</table>

## How to play

### Controls

| Input | Action |
|---|---|
| <kbd>W</kbd> / <kbd>S</kbd> or <kbd>↑</kbd> / <kbd>↓</kbd> | Collective up / down (the chopper holds its hover when you let go) |
| <kbd>A</kbd> / <kbd>D</kbd> or <kbd>←</kbd> / <kbd>→</kbd> | Turn to face left / right (sweeping the mouse across the chopper also turns it) |
| Mouse | Pitch the nose toward the cursor; the gun fires along the nose |
| Click / <kbd>Space</kbd> | Fire |
| Hold <kbd>C</kbd> | Parachute passengers out over a base; they glide to the pad and walk into the hangar |
| <kbd>M</kbd> | Mute |
| <kbd>P</kbd> | Pause (solo only) |
| <kbd>Enter</kbd> | Fly again after game over |

### Tips

- **You don't need to land.** Doors open once the skids are within head height of the ground. Repairs on a base pad do need a proper landing.
- **Mind your aim.** Bullets and blasts hurt civilians as much as enemies.
- **Stay low.** Low flying is fastest. Height widens the map and lets you outrun drones in thin air, but enemies spot you from further away.
- **Hold your bases.** A base with anyone sheltering in it counts as held. Free civilians near a hangar walk in on their own.
- **Watch the HUD.** The left edge shows an altitude ladder and the bottom edge a speed tape with your current top speed. The minimap shows enemies close to civilians out in the open.

## Running locally

Requires Node.js and [`just`](https://github.com/casey/just) (or use the npm scripts).

```sh
just install   # or: npm install
just serve     # or: npm start
```

Then open http://localhost:8080 and pick **Fly solo**. Solo also runs from any static file server.

| URL option | Effect |
|---|---|
| `?seed=N` | Fix the solo world |
| `?terrain=hilly` | Use the hillier terrain profile |
| `?res=1` | Classic chunky cells (half-size cells are the default) |
| `?autostart=1` | Skip the menu |
| `?mp=1` | Show the experimental multiplayer menu |

For multiplayer, open the game with `?mp=1`; every player connects to the same server. The server's `RES` and `TERRAIN` environment variables set cell size (`RES=1` for classic; default fine) and terrain for everyone.

### Tests

```sh
just test
```

This runs headless Chrome smoke and feature tests covering solo and two-player sessions, landing, artillery, civilians, paradrops and terrain. Screenshots land in `.scratch/`.

## Project layout

| Path | What's there |
|---|---|
| `src/world.js` | Chunked cell terrain, seeded generation, damage and collapse |
| `src/entities.js` | Helicopter, tanks, drones, prisons, civilians, bases, guns, engineers |
| `src/game.js` | Simulation, projectiles, effects, networking, render order |
| `src/gl.js` | WebGL2 renderer |
| `src/audio.js` | Procedural 3D WebAudio |
| `src/main.js` | Menu, input and HUD |
| `server/server.js` | Multiplayer relay and static server |
| `infra/` | Static hosting on S3 and CloudFront (Terragrunt + OpenTofu) |
