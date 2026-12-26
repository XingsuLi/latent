// 全部着色器。kernel 部分逐行对应 macOS 版的 Kernels.metal；Core Image 内置滤镜的公式由实测得到。
// 约定：颜色是线性 sRGB（可以小于 0 或大于 1），不预乘 alpha；坐标以左上角为原点，像素中心在 +0.5。

const head = `#version 300 es
precision highp float; precision highp int; precision highp sampler2D; precision highp usampler2D; precision highp sampler3D;
`

const vertex = head + `
void main() { gl_Position = vec4(gl_VertexID == 1 ? 3. : -1., gl_VertexID == 2 ? 3. : -1., 0., 1.); }`

const common = head + `
uniform vec2 uOrigin;      // 目标区域左上角在整幅画面里的坐标
uniform float uFlip;       // 画到画布时 = 画布高度：WebGL 画布的第 0 行在底部
uniform bool uExact;
out vec4 o;
vec2 pos() { return uFlip > 0. ? vec2(gl_FragCoord.x, uFlip - gl_FragCoord.y) : gl_FragCoord.xy + uOrigin; }
#define P pos()
#define I ivec2(floor(pos()))

vec4 at(sampler2D t, ivec4 r, ivec2 p) { return texelFetch(t, clamp(p - r.xy, ivec2(0), r.zw - 1), 0); }
// 双线性采样。硬件插值的权重只有 8 位，用在重采样上会有台阶，分块导出时台阶的位置还会随块变化，所以几何类的步骤用 fine
vec4 fine(sampler2D t, ivec4 r, vec2 p) {
  p = clamp(p - vec2(r.xy), vec2(.5), vec2(r.zw) - .5) - .5;
  ivec2 i = ivec2(p), j = min(i + 1, r.zw - 1); vec2 f = p - vec2(i);
  return mix(mix(texelFetch(t, i, 0), texelFetch(t, ivec2(j.x, i.y), 0), f.x),
             mix(texelFetch(t, ivec2(i.x, j.y), 0), texelFetch(t, j, 0), f.x), f.y);
}
vec4 lin(sampler2D t, ivec4 r, vec2 p) {
  if (uExact) return fine(t, r, p);
  return textureLod(t, clamp(p - vec2(r.xy), vec2(.5), vec2(r.zw) - .5) / vec2(textureSize(t, 0)), 0.);
}
// 取模糊图。模糊图是缩小了 f 倍存的，用三次 B 样条放大回来，既平滑又不用真的生成一张大图
vec3 soft(sampler2D t, ivec4 r, float f, vec2 p) {
  vec4 s;
  if (f < 1.5) s = lin(t, r, p);
  else {
    p = p / f - .5; vec2 i = floor(p), a = p - i, b = 1. - a;
    vec2 w0 = b * b * b / 6., w1 = (4. - 6. * a * a + 3. * a * a * a) / 6., w3 = a * a * a / 6., g0 = w0 + w1, g1 = 1. - g0;
    vec2 h0 = i - .5 + w1 / g0, h1 = i + 1.5 + w3 / g1;
    s = g0.y * (g0.x * lin(t, r, h0) + g1.x * lin(t, r, vec2(h1.x, h0.y)))
      + g1.y * (g0.x * lin(t, r, vec2(h0.x, h1.y)) + g1.x * lin(t, r, h1));
  }
  return s.rgb / max(s.a, 1e-4);
}

float luma(vec3 c) { return dot(c, vec3(.2126, .7152, .0722)); }
vec3 enc(vec3 c) { return pow(max(c, 0.), vec3(1. / 2.2)); }
vec3 dec(vec3 c) { return pow(max(c, 0.), vec3(2.2)); }
vec3 toSRGB(vec3 c) { return mix(c * 12.92, 1.055 * pow(max(c, 1e-6), vec3(1. / 2.4)) - .055, step(.0031308, c)); }
vec3 toLinear(vec3 c) { return mix(c / 12.92, pow((c + .055) / 1.055, vec3(2.4)), step(.04045, c)); }
// 以 pivot 为支点的 S 曲线；k > 1 增加对比，k < 1 降低对比。x 需在 [0,1]
vec3 scurve(vec3 x, float k) {
  const float pv = .46;
  vec3 lo = pv * pow(x / pv, vec3(k)), hi = 1. - (1. - pv) * pow((1. - x) / (1. - pv), vec3(k));
  return mix(lo, hi, step(vec3(pv), x));
}
uniform sampler2D uS; uniform ivec4 uSr;   // 主输入
`

// ---------- 原图 → 线性 sRGB ----------

const raw = `
uniform vec3 uTone;        // boost, boostShadow, edr
uniform float uSensorWhite;
float filmic(float v) { return v * (2.51 * v + .03) / (v * (2.43 * v + .59) + .14); }
// 与 shared/color.ts 的 rawTone 一模一样，改这里时两边一起改
float rawTone(float v) {
  float y = v * (1. - uTone.x) + filmic(v) / filmic(uSensorWhite * (1. + uTone.z)) * uTone.x;
  return y * exp2((uTone.y - 1.) * .9 * (1. - smoothstep(0., .25, y)));
}
vec3 rawTone(vec3 c) { c = max(c, 0.); return vec3(rawTone(c.r), rawTone(c.g), rawTone(c.b)); }
`

const develop = (int: boolean) => common + raw + `
uniform ${int ? 'usampler2D' : 'sampler2D'} uT;
uniform ivec4 uTile;       // 这块纹理覆盖原图的哪个区域
uniform vec2 uStep;        // 一个输出像素对应几个原图像素
uniform int uEncoding;     // 0 sRGB，1 Display P3，2 相机
uniform bool uAlpha, uGamut, uFinish;
uniform mat3 uMatrix; uniform vec3 uGain; uniform float uWhite, uScale;

vec4 px(ivec2 p) {
  vec4 t = vec4(texelFetch(uT, clamp(p - uTile.xy, ivec2(0), uTile.zw - 1), 0))${int ? ' / 65535.' : ''};
  return vec4(uEncoding < 2 ? toLinear(t.rgb) : t.rgb, uAlpha ? t.a : 1.);
}
void main() {
  vec4 c;
  if (uStep.x < 1.0001) c = px(I);
  else {   // 按重叠面积加权平均，也就是精确的面积缩小
    vec2 a = (P - .5) * uStep, b = a + uStep; ivec2 lo = ivec2(floor(a + 1e-3)), hi = ivec2(ceil(b - 1e-3));
    vec4 s = vec4(0.); float n = 0.;
    for (int y = lo.y; y < hi.y; y++) for (int x = lo.x; x < hi.x; x++) {
      vec2 d = min(b, vec2(x, y) + 1.) - max(a, vec2(x, y));
      vec4 t = px(ivec2(x, y)); float w = d.x * d.y;
      s += w * vec4(t.rgb * t.a, t.a); n += w;
    }
    c = vec4(s.rgb / max(s.a, 1e-6), s.a / n);
  }
  if (uEncoding == 1) c.rgb = uMatrix * c.rgb;
  if (uEncoding == 2) {
    vec3 v = c.rgb / uWhite;
    // 三个通道都到顶的地方已经没有颜色信息。白平衡的系数再乘上去会染色，所以拉回中性
    float blown = smoothstep(.9, 1., min(v.r, min(v.g, v.b)));
    v = uMatrix * (v * uGain);
    v = mix(v, vec3(luma(v)), blown) * uScale;
    float L = max(luma(v), 0.), low = min(v.r, min(v.g, v.b));
    if (uGamut && low < 0.) v = L + (v - L) * (L / max(L - low, 1e-9));   // 朝灰色收，直到没有负值
    c.rgb = uFinish ? rawTone(v) : max(v, 0.);
  }
  o = c;
}`

// RAW 降噪：在轻微模糊过的图（uB）上做双边滤波。颜色或明暗不同的邻居不参与，所以边缘两侧不会串色、不起光晕。
// 与滤波结果差得太多的像素是真实的细节，保留原样。uAmount = 亮度, 颜色；uReach = 两者的取样间距
const rawNoise = common + raw + `
uniform sampler2D uB; uniform ivec4 uBr; uniform float uBf; uniform vec2 uAmount, uReach;
void main() {
  vec4 s = at(uS, uSr, I);
  vec3 g = enc(s.rgb), chroma = g - luma(g), c = enc(soft(uB, uBr, uBf, P)), sum = vec3(0.);
  float Y = luma(g), Yc = luma(c), sumY = 0.; vec2 t = .03 + .07 * uAmount.yx, n = vec2(0.);
  for (int y = -2; y <= 2; y++) for (int x = -2; x <= 2; x++) {
    float r = float(x * x + y * y) / 4.;
    if (uAmount.x > 0.) {
      float q = luma(enc(soft(uB, uBr, uBf, P + vec2(x, y) * uReach.x))), d = q - Yc, w = exp(-r - d * d / (2. * t.y * t.y));
      sumY += w * q; n.y += w;
    }
    if (uAmount.y > 0.) {
      vec3 q = enc(soft(uB, uBr, uBf, P + vec2(x, y) * uReach.y)), d = q - c; float w = exp(-r - dot(d, d) / (2. * t.x * t.x));
      sum += w * (q - luma(q)); n.x += w;
    }
  }
  if (uAmount.x > 0.) { sumY /= n.y; Y = mix(Y, sumY, (1. - smoothstep(t.y, 3. * t.y, abs(Y - sumY))) * min(1., uAmount.x * 1.5)); }
  if (uAmount.y > 0.) { sum /= n.x; chroma = mix(chroma, sum, (1. - smoothstep(t.x, 3. * t.x, length(chroma - sum))) * min(1., uAmount.y * 2.)); }
  o = vec4(rawTone(dec(Y + chroma)), s.a);
}`

// ---------- 镜头 ----------

const distort = common + `
uniform vec3 uC; uniform float uK;
void main() {
  vec2 p = (P - uC.xy) / uC.z;
  float f = 1. + uK * dot(p, p);
  if (uK > 0.) f /= 1. + uK;
  o = fine(uS, uSr, uC.xy + p * f * uC.z);
}`

const lens = common + `
uniform vec2 uC, uK; uniform float uV;
void main() {
  vec2 d = P - uC;
  vec4 s = at(uS, uSr, I);
  if (uK.x != 0. || uK.y != 0.) { s.r = fine(uS, uSr, uC + d * (1. + uK.x)).r; s.b = fine(uS, uSr, uC + d * (1. + uK.y)).b; }
  float dist = length(d) / length(uC);
  s.rgb *= exp2(uV * 2.5 * smoothstep(.45 - .5, .45 + .5 + 1e-3, dist));
  o = s;
}`

// ---------- 污点修复：输出带透明度的补丁（预乘），直接叠加到画面上 ----------
// 修复模式 = 取样处的细节（高频）+ 目标处的明暗与颜色（低频，来自模糊图）

const patch = common + `
uniform sampler2D uB, uC; uniform ivec4 uBr, uCr; uniform float uBf, uCf;
uniform vec4 uSpot, uQ;    // 中心 x,y, 半径, 羽化；取样偏移 x,y, 修复模式, 不透明度
void main() {
  float d = distance(P, uSpot.xy) / uSpot.z;
  if (d >= 1.) { o = vec4(0.); return; }
  float a = (1. - smoothstep(1. - uSpot.w, 1., d)) * uQ.w;
  vec2 q = P + uQ.xy;
  vec3 c = fine(uS, uSr, q).rgb;
  if (uQ.z > .5) c += soft(uB, uBr, uBf, P) - soft(uC, uCr, uCf, q);
  o = vec4(max(c, 0.) * a, a);
}`

const copy = common + `void main() { o = at(uS, uSr, I); }`

// ---------- 模糊 ----------

const down = common + `
uniform int uF; uniform bool uAlpha;
void main() {
  ivec2 c = ivec2(floor(P)) * uF; vec4 s = vec4(0.);
  if (uAlpha) {   // 透明处的颜色没有意义，先乘 alpha 再平均
    for (int y = 0; y < uF; y++) for (int x = 0; x < uF; x++) { vec4 t = at(uS, uSr, c + ivec2(x, y)); s += vec4(t.rgb * t.a, t.a); }
    o = s / float(uF * uF);
  } else {        // 一次线性采样正好是 2×2 的平均
    for (int y = 1; y < uF; y += 2) for (int x = 1; x < uF; x += 2) s += lin(uS, uSr, vec2(c + ivec2(x, y)));
    o = s * 4. / float(uF * uF);
  }
}`

const gauss = common + `
uniform vec2 uDir, uTap[12]; uniform int uN;   // uTap：偏移、权重
void main() {
  vec2 p = P; vec4 s = lin(uS, uSr, p) * uTap[0].y;
  for (int i = 1; i < uN; i++) { vec2 d = uDir * uTap[i].x; s += (lin(uS, uSr, p + d) + lin(uS, uSr, p - d)) * uTap[i].y; }
  o = s;
}`

// ---------- 降噪（CINoiseReduction）：与模糊图相差很小的算噪点，抹平；相差大的算边缘，略微锐化 ----------

const denoise = common + `
uniform float uLevel, uSharp;
void main() {
  vec4 s = at(uS, uSr, I); vec3 b = vec3(0.);
  for (int y = -1; y <= 1; y++) for (int x = -1; x <= 1; x++)
    b += lin(uS, uSr, P + vec2(x, y) * 1.2937).rgb * (x == 0 ? .3224 : .3388) * (y == 0 ? .3224 : .3388);
  vec3 d = s.rgb - b, e = abs(d);
  float m = clamp(((e.r + e.g + e.b) / 3. - uLevel) / .02 + 1., 0., 1.);
  o = vec4(b + m * (1. + uSharp) * d, s.a);
}`

// ---------- 影调 → 曲线 → HSL / 黑白 → 色彩分级 → LUT。都是逐像素运算，合成一次绘制 ----------

const color = common + `
uniform bool uToneOn, uCurveOn, uGradeOn; uniform int uHSL, uLutN;
uniform sampler2D uB; uniform ivec4 uBr; uniform float uBf; uniform bool uRegional;
uniform vec3 uGain; uniform vec4 uP1, uP2;
uniform sampler2D uCurve;
uniform float uHue[9], uSat[9], uLum[9];
uniform vec4 uSh, uMid, uHi, uBB;
uniform sampler3D uLut; uniform float uLutMix;

// uGain = 白平衡增益 × 曝光；uP1 = 对比度, 高光, 阴影, 白色；uP2 = 黑色, 亮度, 自然饱和度, 饱和度
// 模糊后的画面用来判断"这一片区域"是亮部还是暗部，从而在提亮阴影时保留局部反差
vec3 tone(vec3 s) {
  vec3 g = enc(max(s, 0.) * uGain);
  float Lb = luma(uRegional ? enc(max(soft(uB, uBr, uBf, P), 0.) * uGain) : g);
  float sm = 1. - smoothstep(0., .55, Lb), hm = smoothstep(.45, 1., Lb);
  g *= exp2(uP1.z * 1.3 * sm * sm + uP1.y * .9 * hm);
  float wp = 1. - .3 * uP1.w, bp = -.12 * uP2.x;
  g = (g - bp) / (wp - bp);
  vec3 x = clamp(g, 0., 1.), over = g - x;
  x = pow(scurve(x, exp2(uP1.x)), vec3(exp2(-uP2.y * .8)));
  g = x + over;
  float L = luma(g), mx = max(max(g.r, g.g), g.b), mn = min(min(g.r, g.g), g.b), sat = (mx - mn) / max(mx, 1e-4);
  g = L + (g - L) * (1. + uP2.w) * (1. + uP2.z * (1. - clamp(sat, 0., 1.)));
  return dec(g);
}

float curve(float v, int k) {
  float f = clamp(v, 0., 1.) * float(textureSize(uCurve, 0).x - 1); int i = int(f);
  return mix(texelFetch(uCurve, ivec2(i, 0), 0)[k], texelFetch(uCurve, ivec2(min(i + 1, textureSize(uCurve, 0).x - 1), 0), 0)[k], f - float(i));
}

vec3 rgb2hsv(vec3 c) {
  vec4 K = vec4(0., -1. / 3., 2. / 3., -1.);
  vec4 p = mix(vec4(c.bg, K.wz), vec4(c.gb, K.xy), step(c.b, c.g)), q = mix(vec4(p.xyw, c.r), vec4(c.r, p.yzx), step(p.x, c.r));
  float d = q.x - min(q.w, q.y), e = 1e-10;
  return vec3(abs(q.z + (q.w - q.y) / (6. * d + e)), d / (q.x + e), q.x);
}
vec3 hsv2rgb(vec3 c) {
  vec4 K = vec4(1., 2. / 3., 1. / 3., 3.);
  vec3 p = abs(fract(c.xxx + K.xyz) * 6. - K.www);
  return c.z * mix(K.xxx, clamp(p - K.xxx, 0., 1.), c.y);
}
// 8 个色带：红 橙 黄 绿 青 蓝 紫 洋红。像素的色相落在两个色带中心之间时线性插值
vec3 hsl(vec3 s) {
  const float cen[9] = float[9](0., 30., 60., 120., 180., 240., 280., 320., 360.);
  vec3 g = enc(s), hsv = rgb2hsv(g);
  float hue = hsv.x * 360., dh = 0., ds = 0., dl = 0.;
  for (int i = 0; i < 8; i++) if (hue >= cen[i] && hue <= cen[i + 1]) {
    float t = (hue - cen[i]) / (cen[i + 1] - cen[i]);
    dh = mix(uHue[i], uHue[i + 1], t); ds = mix(uSat[i], uSat[i + 1], t); dl = mix(uLum[i], uLum[i + 1], t);
  }
  float w = smoothstep(.03, .22, hsv.y);
  if (uHSL == 2) return dec(vec3(luma(g) * (1. + dl * w * .9)));
  hsv.x = fract(hsv.x + dh / 12. + 1.);
  vec3 c = hsv2rgb(hsv); float L = luma(c);
  c = L + (c - L) * (1. + ds);
  return dec(c * (1. + dl * w * .6));
}

// uSh/uMid/uHi: rgb = 零亮度的色偏向量, a = 亮度偏移；uBB = 平衡, 混合, 褪色
vec3 grade(vec3 s) {
  vec3 g = enc(s);
  g = mix(g, g * .80 + .11, uBB.z);
  float L = clamp(luma(g), 0., 1.), sft = uBB.x * .2;
  float ws = 1. - smoothstep(0., .33 + .34 * uBB.y + sft, L), wh = smoothstep(.67 - .34 * uBB.y + sft, 1., L), wm = clamp(1. - ws - wh, 0., 1.);
  g += uSh.rgb * ws + uMid.rgb * wm + uHi.rgb * wh;
  return dec(g * exp2(uSh.a * ws + uMid.a * wm + uHi.a * wh));
}

vec3 lut(vec3 c) {
  c = clamp(toSRGB(c), 0., 1.) * float(uLutN - 1);
  if (!uExact) return toLinear(textureLod(uLut, (c + .5) / float(uLutN), 0.).rgb);
  ivec3 i = min(ivec3(c), uLutN - 2); vec3 f = c - vec3(i), s = vec3(0.);
  for (int k = 0; k < 8; k++) {
    ivec3 d = ivec3(k & 1, (k >> 1) & 1, k >> 2); vec3 w = mix(1. - f, f, vec3(d));
    s += texelFetch(uLut, i + d, 0).rgb * w.x * w.y * w.z;
  }
  return toLinear(s);
}

void main() {
  vec4 s = at(uS, uSr, I); vec3 c = s.rgb;
  if (uToneOn) c = tone(c);
  if (uCurveOn) { vec3 g = enc(c); c = dec(vec3(curve(g.r, 0), curve(g.g, 1), curve(g.b, 2))); }
  if (uHSL > 0) c = hsl(c);
  if (uGradeOn) c = grade(c);
  if (uLutN > 0) c = mix(c, lut(c), uLutMix);
  o = vec4(c, s.a);
}`

// ---------- 去雾（暗通道近似） ----------

const darkest = common + `
uniform ivec2 uDir; uniform int uR; uniform bool uFirst;
float v(ivec2 p) { vec4 s = at(uS, uSr, p); return uFirst ? min(min(s.r, s.g), s.b) * s.a : s.r; }
void main() { ivec2 p = I; float m = v(p); for (int i = 1; i <= uR; i++) m = min(m, min(v(p + uDir * i), v(p - uDir * i))); o = vec4(m, m, m, 1.); }`

const dehaze = common + `
uniform sampler2D uB; uniform ivec4 uBr; uniform float uBf, uAmount;
void main() {
  vec4 s = at(uS, uSr, I); vec3 c = s.rgb;
  if (uAmount >= 0.) {
    float t = max(1. - uAmount * .85 * clamp(soft(uB, uBr, uBf, P).r, 0., 1.), .12);
    c = (c - 1.) / t + 1.;
  } else c = mix(c, vec3(.8), -uAmount * .5);
  o = vec4(max(c, 0.), s.a);
}`

// ---------- 纹理 / 清晰度：按亮度做两种半径的局部反差增强 ----------

const detail = common + `
uniform sampler2D uB, uC; uniform ivec4 uBr, uCr; uniform float uBf, uCf; uniform vec2 uAmount;
void main() {
  vec4 s = at(uS, uSr, I); vec3 g = enc(s.rgb); float L = luma(g);
  float Ls = uAmount.x != 0. ? luma(enc(soft(uB, uBr, uBf, P))) : L, Ll = uAmount.y != 0. ? luma(enc(soft(uC, uCr, uCf, P))) : L;
  float e = 2. * clamp(L, 0., 1.) - 1., m = clamp(1. - e * e, 0., 1.);
  float nL = L + (uAmount.x * (L - Ls) * 1.6 + uAmount.y * (L - Ll) * 1.2) * mix(.35, 1., m);
  o = vec4(dec(g * clamp(max(nL, 0.) / max(L, 1e-4), .35, 3.)), s.a);
}`

// 锐化（CISharpenLuminance）与柔光（CIBloom）：都是和模糊图的差值
const sharpen = common + `
uniform sampler2D uB; uniform ivec4 uBr; uniform float uBf, uAmount;
void main() { vec4 s = at(uS, uSr, I); o = vec4(s.rgb + uAmount * (s.rgb - soft(uB, uBr, uBf, P)), s.a); }`
const glow = common + `
uniform sampler2D uB; uniform ivec4 uBr; uniform float uBf, uAmount;
void main() { vec4 s = at(uS, uSr, I); o = vec4(s.rgb + uAmount * max(soft(uB, uBr, uBf, P) - s.rgb, 0.), s.a); }`

// ---------- 蒙版与局部调整 ----------

const mask = `
uniform int uKind;          // 0 线性 1 径向 2 位图（画笔、主体） 3 亮度范围 4 颜色范围
uniform vec4 uM1, uM2; uniform sampler2D uTex; uniform ivec4 uTexr; uniform vec2 uExt;
uniform sampler2D uBase; uniform ivec4 uBaser; uniform bool uInvert;
float maskAt() {
  if (uKind == 0) {
    vec2 d = uM1.zw - uM1.xy; float t = 1. - clamp(dot(P - uM1.xy, d) / max(dot(d, d), 1e-6), 0., 1.);
    return t * t * (3. - 2. * t);
  }
  if (uKind == 1) {         // uM1 = 中心, 两个半径；uM2 = cos, sin, 内圈比例
    vec2 d = P - uM1.xy;
    vec2 q = vec2(uM2.x * d.x + uM2.y * d.y, -uM2.y * d.x + uM2.x * d.y) / uM1.zw;
    return 1. - clamp((length(q) - uM2.z) / (1. - uM2.z), 0., 1.);
  }
  if (uKind == 2) return clamp(lin(uTex, uTexr, P / uExt * vec2(uTexr.zw)).r, 0., 1.);
  vec3 g = enc(at(uBase, uBaser, I).rgb); float L = luma(g);
  if (uKind == 3) { float f = max(uM1.z, 1e-3); return smoothstep(uM1.x - f, uM1.x, L) * (1. - smoothstep(uM1.y, uM1.y + f, L)); }
  vec3 t = uM1.rgb; float Lt = luma(t);
  vec3 d = vec3(g.r - L - (t.r - Lt), g.b - L - (t.b - Lt), .35 * (L - Lt));
  return 1. - smoothstep(uM2.x, uM2.x + max(uM2.y, 1e-3), length(d));
}
`

// uP1 = 对比度, 高光, 阴影, 饱和度；uP2 = 清晰度, 不透明度
const local = common + mask + `
uniform sampler2D uB; uniform ivec4 uBr; uniform float uBf; uniform vec3 uGain; uniform vec4 uP1; uniform vec2 uP2;
void main() {
  vec4 s = at(uS, uSr, I);
  float a = maskAt(); if (uInvert) a = 1. - a; a *= uP2.y;
  vec3 g = enc(max(s.rgb, 0.) * uGain); float L = luma(g);
  float sm = 1. - smoothstep(0., .55, L), hm = smoothstep(.45, 1., L);
  g *= exp2(uP1.z * 1.3 * sm * sm + uP1.y * .9 * hm);
  vec3 x = clamp(g, 0., 1.), over = g - x;
  g = scurve(x, exp2(uP1.x)) + over;
  if (uP2.x != 0.) {
    float Lc = luma(g), Lb = luma(enc(max(soft(uB, uBr, uBf, P), 0.) * uGain)), nL = Lc + uP2.x * (L - Lb) * 1.2;
    g *= clamp(max(nL, 0.) / max(Lc, 1e-4), 0., 4.);
  }
  float L2 = luma(g);
  g = L2 + (g - L2) * (1. + uP1.w);
  o = vec4(mix(s.rgb, dec(g), a), s.a);
}`
const overlay = common + mask + `
void main() {
  vec4 s = at(uS, uSr, I); float a = maskAt(); if (uInvert) a = 1. - a;
  o = vec4(mix(s.rgb, vec3(1., .12, .08), a * .55), s.a);
}`

// ---------- 几何 + 暗角 + 颗粒 + 预览模式 ----------

const finish = common + `
uniform bool uWarp; uniform mat3 uInverse; uniform ivec4 uBox;   // uBox：整幅原图相对本纹理的左上、右下
uniform vec2 uHalf; uniform vec4 uVig;                            // 数量, 中点, 羽化, 圆度
uniform vec2 uGrain;                                              // 数量, 颗粒大小
uniform int uMode; uniform ivec2 uClip;                           // 1 溢出警告 2 伪色 3/4/5 单通道 6 亮度

vec4 source() {
  if (!uWarp) return at(uS, uSr, I);
  // 矩阵以本区域左上角为原点（由 CPU 双精度算好），大图上也不会丢精度
  vec3 h = uInverse * vec3(gl_FragCoord.xy, 1.);
  if (h.z <= 0.) return vec4(0.);
  vec2 q = clamp(h.xy / h.z, -1e6, 1e6) - .5, i = floor(q), f = q - i; vec4 s = vec4(0.);
  for (int k = 0; k < 4; k++) {
    ivec2 d = ivec2(k & 1, k >> 1), c = ivec2(i) + d;
    if (any(lessThan(c, uBox.xy)) || any(greaterThanEqual(c, uBox.zw))) continue;   // 画面外是透明的
    vec4 t = texelFetch(uS, clamp(c, ivec2(0), uSr.zw - 1), 0); vec2 w = mix(1. - f, f, vec2(d));
    s += w.x * w.y * vec4(t.rgb * t.a, t.a);
  }
  return s.a > 1e-5 ? vec4(s.rgb / s.a, s.a) : vec4(0.);
}

// 每个颗粒格子一组固定的均匀随机数。整数哈希：任何显卡、任何分块、每一帧都一样
float cell(ivec2 c) {
  uvec3 v = uvec3(ivec3(c + 65536, 7)) * 1664525u + 1013904223u;
  v.x += v.y * v.z; v.y += v.z * v.x; v.z += v.x * v.y; v ^= v >> 16u; v.x += v.y * v.z; v.y += v.z * v.x; v.z += v.x * v.y;
  vec3 n = vec3(v >> 8u) / 16777215.; return (n.x + n.y + n.z) / 3.;
}
float noise(vec2 p) {
  p -= .5; ivec2 i = ivec2(floor(p)); vec2 f = p - floor(p);
  return mix(mix(cell(i), cell(i + ivec2(1, 0)), f.x), mix(cell(i + ivec2(0, 1)), cell(i + 1), f.x), f.y);
}

vec3 preview(vec3 c) {
  if (uMode == 1) {
    if (uClip.x > 0 && max(max(c.r, c.g), c.b) >= .995) return vec3(1., 0., 0.);
    if (uClip.y > 0 && max(max(c.r, c.g), c.b) <= .0006) return vec3(0., .1, 1.);
    return c;
  }
  float L = luma(enc(c));
  if (uMode == 2) {
    vec3 v = vec3(L * .75);
    if (L < .02) v = vec3(.45, 0., .65);
    else if (L < .10) v = vec3(0., .2, .9);
    else if (L < .20) v = vec3(.25, .55, .95);
    else if (L >= .38 && L < .42) v = vec3(.2, .72, .25);
    else if (L >= .52 && L < .58) v = vec3(.95, .6, .66);
    else if (L >= .98) v = vec3(1., 0., 0.);
    else if (L >= .90) v = vec3(1., .55, .1);
    else if (L >= .78) v = vec3(.95, .9, .2);
    return dec(v);
  }
  return uMode == 3 ? c.rrr : uMode == 4 ? c.ggg : uMode == 5 ? c.bbb : dec(vec3(L));
}

void main() {
  vec4 s = source(); vec3 c = s.rgb;
  if (uVig.x != 0.) {
    vec2 d = P - uHalf;
    float dist = mix(length(d / uHalf) / 1.41421356, length(d) / length(uHalf), uVig.w);
    c *= exp2(uVig.x * 2.5 * smoothstep(uVig.y - uVig.z * .5, uVig.y + uVig.z * .5 + 1e-3, dist));
  }
  if (uGrain.x > 0.) {
    vec3 g = enc(c); float L = clamp(luma(g), 0., 1.), e = abs(2. * L - 1.);
    c = dec(g + (noise(P / uGrain.y) - .5) * uGrain.x * .55 * mix(.35, 1., 1. - e * e * e));
  }
  if (uMode > 0) c = preview(c);
  o = vec4(c, s.a);
}`

const peaking = common + `
float e(ivec2 d) { vec4 s = at(uS, uSr, I + d); return luma(enc(s.rgb * s.a)); }
void main() {
  vec4 s = at(uS, uSr, I);
  float m = length(vec2(e(ivec2(1, 0)) - e(ivec2(-1, 0)), e(ivec2(0, 1)) - e(ivec2(0, -1))));
  o = vec4(mix(mix(s.rgb, vec3(luma(s.rgb) * .55), .7), vec3(.1, 1., .25), smoothstep(.14, .14 * 1.6, m)), s.a);
}`

// ---------- 输出 ----------

const output = `
uniform mat3 uTo; uniform vec3 uBg; uniform vec2 uSize;   // 目标色彩空间的矩阵、底色（目标空间、线性）、成品尺寸
vec4 fetch(ivec2 p) {   // 先裁到能显示的范围再缩放，否则一个过曝像素会让整条边缘出现锯齿
  if (p.x < 0 || p.y < 0 || p.x >= int(uSize.x) || p.y >= int(uSize.y)) return vec4(0.);
  vec4 s = at(uS, uSr, p); return vec4(clamp(uTo * s.rgb, 0., 1.) * s.a, s.a);
}
`

// 放大或 1:1：成品像素 = 画布坐标 × uMap.xy + uMap.zw
const view = common + output + `
uniform vec4 uMap; uniform bool uNearest;
void main() {
  vec2 p = P * uMap.xy + uMap.zw; vec4 s;
  if (uNearest) s = fetch(ivec2(floor(p)));
  else {
    p -= .5; ivec2 i = ivec2(floor(p)); vec2 f = p - floor(p);
    s = mix(mix(fetch(i), fetch(i + ivec2(1, 0)), f.x), mix(fetch(i + ivec2(0, 1)), fetch(i + 1), f.x), f.y);
  }
  o = vec4(toSRGB(s.rgb + uBg * (1. - s.a)), 1.);
}`

// 缩小：横竖两遍 Mitchell 滤波，滤波器宽度跟着缩小倍数走，所以没有摩尔纹
const resize = common + output + `
uniform bool uSecond, uClampEdge, uKeepAlpha; uniform vec2 uMap;   // 源坐标 = 目标坐标 × uMap.x + uMap.y
float mitchell(float x) {
  x = abs(x);
  return x < 1. ? (7. * x * x * x - 12. * x * x + 16. / 3.) / 6. : x < 2. ? (-7. / 3. * x * x * x + 12. * x * x - 20. * x + 32. / 3.) / 6. : 0.;
}
void main() {
  vec2 p = P; float c = (uSecond ? p.y : p.x) * uMap.x + uMap.y, r = max(uMap.x, 1.), n = 0.; vec4 s = vec4(0.);
  int lim = int(uSecond ? uSize.y : uSize.x) - 1;
  for (int i = int(ceil(c - 2. * r - .5)); i <= int(floor(c + 2. * r - .5)); i++) {
    float w = mitchell((float(i) + .5 - c) / r); int j = uClampEdge ? clamp(i, 0, lim) : i;
    s += w * (uSecond ? (j < 0 || j > lim ? vec4(0.) : at(uS, uSr, ivec2(int(floor(p.x)), j))) : fetch(ivec2(j, int(floor(p.y))))); n += w;
  }
  s = clamp(s / n, 0., 1.);
  if (!uSecond) o = s;
  else if (uKeepAlpha) o = vec4(s.a > 0. ? toSRGB(clamp(s.rgb / s.a, 0., 1.)) : vec3(0.), s.a);
  else o = vec4(toSRGB(s.rgb + uBg * (1. - s.a)), 1.);
}`

const encodeBody = `
uniform bool uAdobe, uKeepAlpha;
vec4 encoded() {
  vec4 s = at(uS, uSr, I);
  vec3 c = clamp(uTo * (uKeepAlpha ? s.rgb : s.rgb * s.a), 0., 1.);
  return vec4(uAdobe ? pow(c, vec3(256. / 563.)) : toSRGB(c), uKeepAlpha ? s.a : 1.);
}
`
const encode8 = common + output + encodeBody + `void main() { o = floor(encoded() * 255. + .5) / 255.; }`
const encode16 = (common + output + encodeBody).replace('out vec4 o;', 'out uvec4 o;') + `void main() { o = uvec4(floor(encoded() * 65535. + .5)); }`

// ---------- 画笔：一串圆形软印章 ----------

const dabVertex = head + `
layout(location = 0) in vec2 aCenter; uniform vec2 uSize; uniform float uRadius; out vec2 vD;
void main() {
  vD = vec2(gl_VertexID & 1, gl_VertexID >> 1) * 2. - 1.;
  gl_Position = vec4((aCenter + vD * uRadius) / uSize * 2. - 1., 0., 1.);
}`
const dab = head + `
in vec2 vD; uniform float uInner, uFlow, uValue; out vec4 o;
void main() {
  float d = length(vD); if (d > 1.) discard;
  float a = uFlow * (1. - clamp((d - uInner) / (1. - uInner), 0., 1.));
  o = vec4(uValue * a, 0., 0., a);
}`

const pass = (fragment: string): [string, string] => [vertex, fragment]
/** 程序名 → [顶点着色器, 片元着色器] */
export const sources: Record<string, [string, string]> = {
  develop8: pass(develop(false)), develop16: pass(develop(true)), rawNoise: pass(rawNoise),
  distort: pass(distort), lens: pass(lens), patch: pass(patch), copy: pass(copy),
  down: pass(down), gauss: pass(gauss), denoise: pass(denoise), color: pass(color),
  darkest: pass(darkest), dehaze: pass(dehaze), detail: pass(detail), sharpen: pass(sharpen), glow: pass(glow),
  local: pass(local), overlay: pass(overlay), finish: pass(finish), peaking: pass(peaking),
  view: pass(view), resize: pass(resize), encode8: pass(encode8), encode16: pass(encode16), dab: [dabVertex, dab],
}
