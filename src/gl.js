// Minimal WebGL2 renderer: sky, terrain chunks (material textures), sprites
// (RGBA cell textures with rotation/flip) and point particles.

const QUAD_VS = `#version 300 es
in vec2 a_pos;
uniform vec2 u_cam, u_half, u_center, u_size;
uniform float u_rot, u_sx;
out vec2 v_uv;
void main() {
  vec2 p = a_pos * u_size;
  p.x *= u_sx;
  float c = cos(u_rot), s = sin(u_rot);
  p = vec2(c * p.x - s * p.y, s * p.x + c * p.y);
  vec2 w = u_center + p;
  gl_Position = vec4((w - u_cam) / u_half, 0.0, 1.0);
  v_uv = a_pos + 0.5;
}`;

const SPRITE_FS = `#version 300 es
precision mediump float;
uniform sampler2D u_tex;
uniform vec4 u_tint;
in vec2 v_uv;
out vec4 o;
void main() {
  vec4 c = texture(u_tex, v_uv) * u_tint;
  if (c.a < 0.01) discard;
  o = c;
}`;

const TERRAIN_FS = `#version 300 es
precision highp float;
uniform sampler2D u_tex, u_bg;
uniform vec2 u_tsize;
uniform float u_x0, u_res;
in vec2 v_uv;
out vec4 o;
float h(vec2 p) { return fract(sin(dot(p, vec2(12.9898, 78.233))) * 43758.5453); }
int mat(ivec2 c) {
  if (c.y < 0) return 3;
  if (c.y >= int(u_tsize.y)) return 0;
  c.x = clamp(c.x, 0, int(u_tsize.x) - 1); // neighbour chunks: assume continuation
  return int(texelFetch(u_tex, c, 0).r * 255.0 + 0.5);
}
bool air(int m) { return m == 0 || m >= 6; } // vegetation reads as open air to the ground's shading
void main() {
  ivec2 c = min(ivec2(floor(v_uv * u_tsize)), ivec2(u_tsize) - 1);
  int m = mat(c);
  vec2 wc = vec2(float(c.x) / u_res + u_x0, float(c.y) / u_res);          // world units
  float n = h(vec2(c) + vec2(u_x0 * u_res, 0.0)), n2 = h(floor(wc / vec2(4.0, 3.0)) + 7.0);
  if (m == 0) {
    if (texelFetch(u_bg, c, 0).r < 0.5) discard;
    // backdrop wall behind dug-out ground / caves
    vec3 b = mix(vec3(0.17, 0.12, 0.08), vec3(0.22, 0.16, 0.1), n2) * (0.85 + 0.2 * n);
    o = vec4(b * mix(0.6, 1.0, clamp(wc.y / 110.0, 0.0, 1.0)), 1.0);
    return;
  }
  vec3 col;
  if (m == 6) { // bark: vertical streaks, darker on the shaded side
    float st = h(vec2(float(c.x), floor(float(c.y) / 3.0)) + 3.0);
    col = mix(vec3(0.24, 0.16, 0.1), vec3(0.36, 0.25, 0.15), st) * (0.9 + 0.15 * n);
    if (mat(c + ivec2(1, 0)) != 6) col *= 0.78;
    col *= mix(0.6, 1.0, clamp(wc.y / 110.0, 0.0, 1.0));
    o = vec4(col, 1.0);
    return;
  }
  if (m == 7) { // leaves: clumpy mottling, lit from above, shaded underneath
    float cl = h(floor(wc / 1.7) + 19.0);
    col = mix(vec3(0.14, 0.3, 0.1), vec3(0.27, 0.45, 0.15), cl) * (0.8 + 0.35 * n);
    int above = int(mat(c + ivec2(0, 1)) != 7) + int(mat(c + ivec2(0, 2)) != 7);
    int below = int(mat(c + ivec2(0, -1)) != 7);
    col *= 1.0 + 0.16 * float(above);
    if (below > 0) col *= 0.75;
    if (mat(c + ivec2(1, 0)) != 7 || mat(c + ivec2(-1, 0)) != 7) col *= 0.9;
    col *= mix(0.6, 1.0, clamp(wc.y / 110.0, 0.0, 1.0));
    o = vec4(col, 1.0);
    return;
  }
  if (m == 1) col = mix(vec3(0.42, 0.29, 0.17), vec3(0.54, 0.38, 0.22), n2) * (0.86 + 0.26 * n);
  else if (m == 2) col = mix(vec3(0.36, 0.35, 0.35), vec3(0.52, 0.5, 0.47), n2) * (0.82 + 0.3 * n);
  else if (m == 3) col = vec3(0.17, 0.16, 0.18) * (0.8 + 0.4 * n);
  else if (m == 4) col = vec3(0.6, 0.6, 0.56) * (0.9 + 0.14 * n) * (int(floor(wc.y)) % 4 == 0 && fract(wc.y) * u_res < 1.0 ? 0.85 : 1.0);
  else col = mix(vec3(0.3, 0.46, 0.17), vec3(0.42, 0.56, 0.22), n2) * (0.85 + 0.3 * n);
  // crater/cave edges: darken cells that border air (except straight up)
  int e = int(air(mat(c + ivec2(1, 0)))) + int(air(mat(c + ivec2(-1, 0)))) + int(air(mat(c + ivec2(0, -1))));
  if (m != 5 && e > 0) col *= 0.72;
  if (m != 5 && air(mat(c + ivec2(0, 1)))) col *= 1.15;
  col *= mix(0.5, 1.0, clamp(wc.y / 110.0, 0.0, 1.0));
  o = vec4(col, 1.0);
}`;

const SKY_VS = `#version 300 es
in vec2 a_pos;
out vec2 v_uv;
void main() { gl_Position = vec4(a_pos * 2.0, 0.0, 1.0); v_uv = a_pos + 0.5; }`;

const SKY_FS = `#version 300 es
precision highp float;
uniform vec2 u_cam, u_half;
uniform float u_time;
in vec2 v_uv;
out vec4 o;
float h1(float x) { return fract(sin(x * 127.1) * 43758.5453); }
float n1(float x) { float i = floor(x), f = fract(x); return mix(h1(i), h1(i + 1.0), f * f * (3.0 - 2.0 * f)); }
float h2(vec2 p) { return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453); }
float n2(vec2 p) { vec2 i = floor(p), f = fract(p); f = f * f * (3.0 - 2.0 * f);
  return mix(mix(h2(i), h2(i + vec2(1, 0)), f.x), mix(h2(i + vec2(0, 1)), h2(i + vec2(1, 1)), f.x), f.y); }
void main() {
  vec2 w = u_cam + (v_uv * 2.0 - 1.0) * u_half;
  float t = clamp(w.y / 256.0, 0.0, 1.0);
  vec3 col = mix(vec3(0.93, 0.78, 0.6), vec3(0.38, 0.58, 0.8), smoothstep(0.1, 0.9, t));
  // thin air above the old ceiling: deepening blue
  col = mix(col, vec3(0.13, 0.25, 0.5), smoothstep(256.0, 700.0, w.y));
  // clouds
  vec2 cp = vec2(w.x * 0.4 + u_cam.x * 0.6 + u_time * 2.0, w.y) / vec2(60.0, 18.0);
  float cl = n2(cp) * 0.6 + n2(cp * 2.1) * 0.3 + n2(cp * 4.3) * 0.1;
  cl = smoothstep(0.58, 0.75, cl) * smoothstep(120.0, 190.0, w.y) * (1.0 - smoothstep(300.0, 400.0, w.y));
  col = mix(col, vec3(1.0, 0.98, 0.95), cl * 0.8);
  // parallax ridges, far to near
  for (int i = 0; i < 3; i++) {
    float fi = float(i);
    float f = 0.15 + fi * 0.2;
    float sx = u_cam.x * f + (w.x - u_cam.x);
    float sy = u_cam.y * (0.2 + fi * 0.2) + (w.y - u_cam.y);
    float s = 140.0 - fi * 35.0;
    float hm = 70.0 + fi * 4.0 + (n1(sx / s + fi * 17.0) * 0.7 + n1(sx / (s * 0.3) + fi * 5.0) * 0.3) * (55.0 - fi * 12.0);
    vec3 rc = mix(vec3(0.7, 0.74, 0.82), vec3(0.5, 0.58, 0.64), fi / 2.0);
    if (sy < hm) col = mix(col, rc, 0.85);
  }
  o = vec4(col, 1.0);
}`;

const PART_VS = `#version 300 es
in vec2 a_p;
in float a_s;
in vec4 a_c;
uniform vec2 u_cam, u_half;
uniform float u_ppc;
out vec4 v_c;
void main() {
  gl_Position = vec4((a_p - u_cam) / u_half, 0.0, 1.0);
  gl_PointSize = max(1.0, a_s * u_ppc);
  v_c = a_c;
}`;
const PART_FS = `#version 300 es
precision mediump float;
uniform float u_soft;
in vec4 v_c;
out vec4 o;
void main() {
  float a = v_c.a;
  if (u_soft > 0.5) { float d = length(gl_PointCoord - 0.5) * 2.0; a *= clamp(1.0 - d * d, 0.0, 1.0); }
  else if (u_soft < -0.5) { float d = length(gl_PointCoord - 0.5) * 2.0; if (d > 1.0) discard; }
  o = vec4(v_c.rgb * a, a);
}`;

// Dust is rendered to a half-res buffer, then composited with its opacity
// soft-capped (tanh): thin dust reads as before, but any pile-up of puffs
// saturates at u_cap instead of becoming an opaque wall.
const DUST_FS = `#version 300 es
precision mediump float;
uniform sampler2D u_tex;
uniform float u_cap;
in vec2 v_uv;
out vec4 o;
void main() {
  vec4 c = texture(u_tex, v_uv);
  if (c.a < 0.003) discard;
  float a = u_cap * tanh(c.a / u_cap);
  o = vec4(c.rgb * (a / c.a), a);
}`;

function compile(gl, vs, fs) {
  const p = gl.createProgram();
  for (const [type, src] of [[gl.VERTEX_SHADER, vs], [gl.FRAGMENT_SHADER, fs]]) {
    const s = gl.createShader(type);
    gl.shaderSource(s, src); gl.compileShader(s);
    if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error('Shader: ' + gl.getShaderInfoLog(s));
    gl.attachShader(p, s);
  }
  gl.bindAttribLocation(p, 0, 'a_pos');
  gl.bindAttribLocation(p, 0, 'a_p');
  gl.bindAttribLocation(p, 1, 'a_s');
  gl.bindAttribLocation(p, 2, 'a_c');
  gl.linkProgram(p);
  if (!gl.getProgramParameter(p, gl.LINK_STATUS)) throw new Error('Link: ' + gl.getProgramInfoLog(p));
  const u = {};
  const n = gl.getProgramParameter(p, gl.ACTIVE_UNIFORMS);
  for (let i = 0; i < n; i++) { const info = gl.getActiveUniform(p, i); u[info.name] = gl.getUniformLocation(p, info.name); }
  return { p, u };
}

export class Renderer {
  constructor(canvas) {
    this.canvas = canvas;
    const gl = canvas.getContext('webgl2', { antialias: false, premultipliedAlpha: true, alpha: false });
    if (!gl) throw new Error('WebGL2 is not available in this browser.');
    this.gl = gl;
    this.sprite = compile(gl, QUAD_VS, SPRITE_FS);
    this.terrain = compile(gl, QUAD_VS, TERRAIN_FS);
    this.sky = compile(gl, SKY_VS, SKY_FS);
    this.part = compile(gl, PART_VS, PART_FS);
    this.dust = compile(gl, SKY_VS, DUST_FS);
    this.dustFbo = null;

    this.quadVao = gl.createVertexArray();
    gl.bindVertexArray(this.quadVao);
    const qb = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, qb);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-0.5, -0.5, 0.5, -0.5, -0.5, 0.5, 0.5, 0.5]), gl.STATIC_DRAW);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);

    this.partVao = gl.createVertexArray();
    gl.bindVertexArray(this.partVao);
    this.partBuf = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, this.partBuf);
    gl.bufferData(gl.ARRAY_BUFFER, 4 * 7 * 40000, gl.DYNAMIC_DRAW);
    gl.enableVertexAttribArray(0); gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 28, 0);
    gl.enableVertexAttribArray(1); gl.vertexAttribPointer(1, 1, gl.FLOAT, false, 28, 8);
    gl.enableVertexAttribArray(2); gl.vertexAttribPointer(2, 4, gl.FLOAT, false, 28, 12);
    gl.bindVertexArray(null);

    this.white = this.createTexRGBA(1, 1, new Uint8Array([255, 255, 255, 255]));
    this.cam = [0, 0];
    this.half = [100, 100];
    this.viewH = 200;
    gl.enable(gl.BLEND);
    gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
    this.resize();
  }

  resize() {
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const w = Math.floor(this.canvas.clientWidth * dpr), h = Math.floor(this.canvas.clientHeight * dpr);
    if (this.canvas.width !== w || this.canvas.height !== h) { this.canvas.width = w; this.canvas.height = h; }
    this.gl.viewport(0, 0, w, h);
    this.half = [this.viewH / 2 * (w / h), this.viewH / 2];
    this.ppc = h / this.viewH;
  }

  setCamera(x, y) { this.cam[0] = x; this.cam[1] = y; }

  screenToWorld(sx, sy) {
    const r = this.canvas.getBoundingClientRect();
    return [this.cam[0] + ((sx - r.left) / r.width * 2 - 1) * this.half[0], this.cam[1] - ((sy - r.top) / r.height * 2 - 1) * this.half[1]];
  }

  createTexR8(w, h, data) {
    const gl = this.gl, t = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, t);
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.R8, w, h, 0, gl.RED, gl.UNSIGNED_BYTE, data);
    this._nearest();
    return t;
  }
  updateTexR8(t, w, h, data) {
    const gl = this.gl;
    gl.bindTexture(gl.TEXTURE_2D, t);
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
    gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, w, h, gl.RED, gl.UNSIGNED_BYTE, data);
  }
  createTexRGBA(w, h, data) {
    const gl = this.gl, t = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, t);
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, w, h, 0, gl.RGBA, gl.UNSIGNED_BYTE, data);
    this._nearest();
    return t;
  }
  updateTexRGBA(t, w, h, data) {
    const gl = this.gl;
    gl.bindTexture(gl.TEXTURE_2D, t);
    gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, w, h, gl.RGBA, gl.UNSIGNED_BYTE, data);
  }
  deleteTex(t) { this.gl.deleteTexture(t); }
  _nearest() {
    const gl = this.gl;
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  }

  drawSky(time) {
    const gl = this.gl, s = this.sky;
    gl.useProgram(s.p);
    gl.uniform2fv(s.u.u_cam, this.cam);
    gl.uniform2fv(s.u.u_half, this.half);
    gl.uniform1f(s.u.u_time, time);
    gl.bindVertexArray(this.quadVao);
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
  }

  _quad(prog, cx, cy, w, h, rot, sx) {
    const gl = this.gl;
    gl.uniform2fv(prog.u.u_cam, this.cam);
    gl.uniform2fv(prog.u.u_half, this.half);
    gl.uniform2f(prog.u.u_center, cx, cy);
    gl.uniform2f(prog.u.u_size, w, h);
    gl.uniform1f(prog.u.u_rot, rot);
    gl.uniform1f(prog.u.u_sx, sx);
    gl.bindVertexArray(this.quadVao);
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
  }

  drawChunk(tex, bgTex, x0, cw, wh, res = 1) {
    const gl = this.gl, p = this.terrain;
    gl.useProgram(p.p);
    gl.activeTexture(gl.TEXTURE1);
    gl.bindTexture(gl.TEXTURE_2D, bgTex);
    gl.uniform1i(p.u.u_bg, 1);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.uniform1i(p.u.u_tex, 0);
    gl.uniform2f(p.u.u_tsize, cw * res, wh * res);
    gl.uniform1f(p.u.u_x0, x0);
    gl.uniform1f(p.u.u_res, res);
    this._quad(p, x0 + cw / 2, wh / 2, cw, wh, 0, 1);
  }

  drawSprite(tex, cx, cy, w, h, rot = 0, sx = 1, tint = [1, 1, 1, 1]) {
    const gl = this.gl, p = this.sprite;
    gl.useProgram(p.p);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.uniform1i(p.u.u_tex, 0);
    gl.uniform4f(p.u.u_tint, tint[0] * tint[3], tint[1] * tint[3], tint[2] * tint[3], tint[3]);
    this._quad(p, cx, cy, w, h, rot, sx);
  }

  drawRect(cx, cy, w, h, rot, color) { this.drawSprite(this.white, cx, cy, w, h, rot, 1, color); }

  beginDust() {
    const gl = this.gl, w = Math.max(1, this.canvas.width >> 1), h = Math.max(1, this.canvas.height >> 1);
    if (!this.dustFbo || this.dustW !== w || this.dustH !== h) {
      if (this.dustFbo) { gl.deleteFramebuffer(this.dustFbo); gl.deleteTexture(this.dustTex); }
      this.dustTex = gl.createTexture();
      gl.bindTexture(gl.TEXTURE_2D, this.dustTex);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, w, h, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      this.dustFbo = gl.createFramebuffer();
      gl.bindFramebuffer(gl.FRAMEBUFFER, this.dustFbo);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, this.dustTex, 0);
      this.dustW = w; this.dustH = h;
    }
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.dustFbo);
    gl.viewport(0, 0, w, h);
    gl.clearColor(0, 0, 0, 0);
    gl.clear(gl.COLOR_BUFFER_BIT);
    this._ppc = this.ppc; this.ppc = this.ppc * h / this.canvas.height;
  }

  endDust(cap) {
    const gl = this.gl;
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.viewport(0, 0, this.canvas.width, this.canvas.height);
    this.ppc = this._ppc;
    const p = this.dust;
    gl.useProgram(p.p);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, this.dustTex);
    gl.uniform1i(p.u.u_tex, 0);
    gl.uniform1f(p.u.u_cap, cap);
    gl.bindVertexArray(this.quadVao);
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
  }

  drawParticles(data, count, mode) {
    if (!count) return;
    const gl = this.gl, p = this.part;
    gl.useProgram(p.p);
    gl.uniform2fv(p.u.u_cam, this.cam);
    gl.uniform2fv(p.u.u_half, this.half);
    gl.uniform1f(p.u.u_ppc, this.ppc);
    gl.uniform1f(p.u.u_soft, mode === 'soft' || mode === 'add' ? 1 : mode === 'round' ? -1 : 0);
    if (mode === 'add') gl.blendFunc(gl.ONE, gl.ONE);
    gl.bindVertexArray(this.partVao);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.partBuf);
    gl.bufferSubData(gl.ARRAY_BUFFER, 0, data, 0, count * 7);
    gl.drawArrays(gl.POINTS, 0, count);
    if (mode === 'add') gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
  }
}
