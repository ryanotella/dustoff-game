# DUSTOFF

Fly out, break them out, bring them home.

An infinite side-scrolling rescue-helicopter game on destructible cell terrain. Written in vanilla ES modules and raw WebGL2, with no build step.

**Play it in your browser:** https://d2jx8g0tm7lyfg.cloudfront.net (solo only)

![Shooting open a prison while a tank closes in](docs/screenshots/prison-breakout.png)

## How to play

Shoot prisons open or find hatches to free civilians. Land near them so they can board, then fly them back to a base pad. The further you fly from home, the tougher the tanks, drones and flak get.

### Controls

| Input | Action |
|---|---|
| **W / S** or **↑ / ↓** | Collective up / down (the chopper holds its hover when you let go) |
| **A / D** or **← / →** | Turn to face left / right (sweeping the mouse across the chopper also turns it) |
| **Mouse** | Pitch the nose toward the cursor; the gun fires along the nose |
| **Click / Space** | Fire |
| **C** (hold) | Parachute passengers out over a base; they glide to the pad and walk into the hangar |
| **M** | Mute |
| **P** | Pause (solo only) |
| **Enter** | Fly again after game over |

### Tips

- Doors open once the skids are within head height of the ground, so you don't need a full landing to board or unload. Repairing on a base pad does need one.
- Rescued civilians shelter in the hangar. Some volunteer as engineers who build two artillery guns and refill cratered ground. A base with anyone in it counts as held.
- Free civilians near a hangar walk in by themselves.
- Low flying is fastest. Flying high widens the map and lets you outrun drones in the thin air, but enemies spot you from further away and the chopper slows down.
- Bullets hurt civilians too, so aim carefully around prisons.

![A base with both artillery guns online, chopper repairing on the pad](docs/screenshots/base-artillery.png)

![Parachuting rescued civilians onto a base pad in hilly terrain](docs/screenshots/parachute-drop.png)

![A shot-down helicopter falling in flames](docs/screenshots/helicopter-down.png)

## Running locally

```sh
npm install
just serve   # or: npm start
```

Then open http://localhost:8080. Solo works from any static server. Multiplayer needs the bundled Node `ws` server, and every player must connect to the same one.

URL options:

- `?seed=N` fixes the solo world
- `?terrain=hilly` picks the hillier terrain profile
- `?res=2` halves the cell size for finer detail
- `?autostart=1` skips the menu

`just test` runs the headless Chrome smoke and feature tests.
