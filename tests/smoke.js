// Headless smoke test: boots the server, flies a solo game and a two-player
// session, fails on any page error, and writes screenshots to .scratch/.
import { spawn } from 'node:child_process';
import { chromium } from 'playwright';

const PORT = 8137;
const URL = `http://localhost:${PORT}/`;
const shots = process.env.SHOTS || '.scratch';
const srv = spawn(process.execPath, ['server/server.js'], { env: { ...process.env, PORT, SEED: '424242' }, stdio: ['ignore', 'pipe', 'inherit'] });
await new Promise((resolve, reject) => {
  srv.stdout.once('data', resolve);
  srv.once('exit', (code) => reject(new Error(`server exited (${code}) before listening`)));
});

let browser;
const launch = () => chromium.launch({ channel: 'chrome', headless: true, args: ['--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--autoplay-policy=no-user-gesture-required'] });
const errors = [];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function page(name) {
  const p = await browser.newPage({ viewport: { width: 1280, height: 720 } });
  p.on('pageerror', (e) => errors.push(`${name}: ${e.message}`));
  p.on('console', (m) => { if (m.type() === 'error') errors.push(`${name} console: ${m.text()}`); });
  return p;
}

try {
  browser = await launch();
  // ---- solo
  const a = await page('solo');
  await a.goto(URL + '?seed=1234&autostart=1');
  await sleep(1500);
  await a.screenshot({ path: `${shots}/01-start.png` });
  // fly right, nose down, firing at the ground
  await a.mouse.move(1000, 600);
  await a.keyboard.down('KeyW'); await sleep(900); await a.keyboard.up('KeyW');
  await a.keyboard.down('Space'); await sleep(2500); await a.keyboard.up('Space');
  await a.screenshot({ path: `${shots}/02-firing.png` });
  // teleport near the first prison to exercise enemies, prisons, civilians
  const info = await a.evaluate(() => {
    const g = window.__game;
    let prison = null;
    for (let ci = 2; ci < 40 && !prison; ci++) {
      const i = g.world.features(ci).findIndex((f) => f.type === 'prison');
      if (i >= 0) prison = { ci, i, f: g.world.features(ci)[i] };
    }
    g.me.x = prison.f.x0 - 50; g.me.y = prison.f.h + 30; g.me.vx = 0; g.me.vy = 0;
    g.cam[0] = g.me.x; g.cam[1] = g.me.y;
    return { id: `${prison.ci}:${prison.i}`, x: (prison.f.x0 + prison.f.x1) / 2, h: prison.f.h };
  });
  await sleep(500);
  // aim at the prison and shoot it open
  const aim = async () => {
    const pt = await a.evaluate(({ x, h }) => {
      const r = window.__game.r;
      return [((x - r.cam[0]) / r.half[0] + 1) / 2 * innerWidth, (1 - ((h + 10 - r.cam[1]) / r.half[1] + 1) / 2) * innerHeight];
    }, info);
    await a.mouse.move(pt[0], pt[1]);
  };
  for (let i = 0; i < 12; i++) { await aim(); await a.keyboard.down('Space'); await sleep(300); }
  await a.keyboard.up('Space');
  await sleep(1500);
  await a.screenshot({ path: `${shots}/03-prison.png` });
  const state = await a.evaluate((id) => {
    const g = window.__game, p = g.ents.get(id);
    const civs = [...g.ents.values()].filter((e) => e.type === 'civ').length;
    const tanks = [...g.ents.values()].filter((e) => e.type === 'tank').length;
    return { prisonHp: p.hp, breached: p.breached, civs, tanks, hp: g.me.hp, parts: g.particles.n, chunks: g.world.chunks.size };
  }, info.id);
  console.log('solo state', state);
  if (!state.breached) errors.push('prison was not breached by gunfire');

  // land next to civilians and check boarding
  await a.evaluate((x) => {
    const g = window.__game;
    g.me.x = x - 30; g.me.y = g.world.heightAt(x - 30) + 12; g.me.vx = 0; g.me.vy = 0; g.me.rot = 0;
  }, info.x);
  await a.mouse.move(1100, 360);
  await a.keyboard.down('KeyS'); await sleep(2500); await a.keyboard.up('KeyS');
  await sleep(4000);
  const board = await a.evaluate(() => ({ p: window.__game.me.passengers, landed: window.__game.me.landed, hp: window.__game.me.hp }));
  console.log('boarding', board);
  await a.screenshot({ path: `${shots}/04-landed.png` });

  // ---- multiplayer: two clients sharing the home base
  const p1 = await page('mp1'), p2 = await page('mp2');
  for (const [p, n] of [[p1, 'Alpha'], [p2, 'Bravo']]) {
    await p.goto(URL + '?mp=1');
    await p.fill('#name', n);
    await p.click('#multi');
  }
  await sleep(2500);
  await p1.keyboard.down('KeyW'); await sleep(600); await p1.keyboard.up('KeyW');
  await p1.mouse.move(900, 600); await p1.keyboard.down('Space'); await sleep(1200); await p1.keyboard.up('Space');
  await sleep(800);
  // edits (bullets, rotor clipping trees) may still be in flight: wait for agreement
  const snap = () => Promise.all([p1, p2].map((p) => p.evaluate(() => {
    const g = window.__game;
    let solid = 0;
    for (let ci = -2; ci <= 2; ci++) { let i = 0; for (const v of g.world.chunk(ci).data) { if (v) solid = (solid * 31 + i) >>> 0; i++; } }
    return { id: g.net.id, seed: g.world.seed, remotes: [...g.remote.keys()], owners: g.net.owners.size, solid };
  })));
  let mp = await snap();
  for (let t = 0; t < 10 && mp[0].solid !== mp[1].solid; t++) { await sleep(500); mp = await snap(); }
  console.log('mp', mp);
  if (mp[0].seed !== mp[1].seed) errors.push('mp seeds differ');
  if (mp[0].solid !== mp[1].solid) errors.push('mp terrain diverged between clients');
  if (!mp[0].remotes.length || !mp[1].remotes.length) errors.push('mp players do not see each other');
  await p2.screenshot({ path: `${shots}/05-mp.png` });
} finally {
  await browser?.close();
  srv.kill();
}
if (errors.length) { console.error('ERRORS:\n' + [...new Set(errors)].join('\n')); process.exit(1); }
console.log('smoke ok');
