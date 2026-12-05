// Latent 的 Core Image 自定义滤镜（Metal Shading Language）。
// 工作色彩空间是线性 sRGB（半精度浮点）。影调类运算先编码到感知空间（gamma 2.2）再算，
// 这样滑块的手感才接近人眼的明暗感受。
#include <CoreImage/CoreImage.h>
using namespace metal;

static inline float luma(float3 c) { return dot(c, float3(0.2126, 0.7152, 0.0722)); }
static inline float3 enc(float3 c) { return pow(max(c, float3(0.0)), float3(1.0 / 2.2)); }
static inline float3 dec(float3 c) { return pow(max(c, float3(0.0)), float3(2.2)); }

static inline float3 rgb2hsv(float3 c) {
    float4 K = float4(0.0, -1.0 / 3.0, 2.0 / 3.0, -1.0);
    float4 p = mix(float4(c.bg, K.wz), float4(c.gb, K.xy), step(c.b, c.g));
    float4 q = mix(float4(p.xyw, c.r), float4(c.r, p.yzx), step(p.x, c.r));
    float d = q.x - min(q.w, q.y);
    float e = 1.0e-10;
    return float3(abs(q.z + (q.w - q.y) / (6.0 * d + e)), d / (q.x + e), q.x);
}

static inline float3 hsv2rgb(float3 c) {
    float4 K = float4(1.0, 2.0 / 3.0, 1.0 / 3.0, 3.0);
    float3 p = abs(fract(c.xxx + K.xyz) * 6.0 - K.www);
    return c.z * mix(K.xxx, clamp(p - K.xxx, 0.0, 1.0), c.y);
}

// 以 pivot 为支点的 S 曲线；k > 1 增加对比，k < 1 降低对比。x 需在 [0,1]。
static inline float3 scurve(float3 x, float k) {
    const float pv = 0.46;
    float3 lo = pv * pow(x / pv, float3(k));
    float3 hi = 1.0 - (1.0 - pv) * pow((1.0 - x) / (1.0 - pv), float3(k));
    return mix(lo, hi, step(float3(pv), x));
}


// 所有滤镜都通过它输出：颜色乘以 alpha（预乘）。图像范围之外 alpha 为 0，
// 于是即使 Core Image 在范围外执行了内核，结果也一定是透明的。
static inline float4 outp(float3 c, float a) { return float4(c * a, a); }
static inline float4 outp(float r, float g, float b, float a) { return float4(float3(r, g, b) * a, a); }

extern "C" { namespace coreimage {

// ---------- 全局影调与色彩 ----------
// gain = 白平衡增益 × 曝光；p1 = 对比度, 高光, 阴影, 白色；p2 = 黑色, 亮度, 自然饱和度, 饱和度
// b 是模糊后的画面，用来判断"这一片区域"是亮部还是暗部，从而在提亮阴影时保留局部反差。
float4 toneKernel(sample_t s, sample_t b, float4 gain, float4 p1, float4 p2) {
    float3 g = enc(max(s.rgb, 0.0) * gain.rgb);
    float Lb = luma(enc(max(b.rgb, 0.0) * gain.rgb));
    float sm = 1.0 - smoothstep(0.0, 0.55, Lb);
    float hm = smoothstep(0.45, 1.0, Lb);
    g *= exp2(p1.z * 1.3 * sm * sm + p1.y * 0.9 * hm);

    float wp = 1.0 - 0.3 * p1.w;
    float bp = -0.12 * p2.x;
    g = (g - bp) / (wp - bp);

    float3 x = clamp(g, 0.0, 1.0);
    float3 over = g - x;
    x = scurve(x, exp2(p1.x));
    x = pow(x, float3(exp2(-p2.y * 0.8)));
    g = x + over;

    float L = luma(g);
    float mx = max(max(g.r, g.g), g.b);
    float mn = min(min(g.r, g.g), g.b);
    float sat = (mx - mn) / max(mx, 1.0e-4);
    float f = (1.0 + p2.w) * (1.0 + p2.z * (1.0 - clamp(sat, 0.0, 1.0)));
    g = L + (g - L) * f;
    return outp(dec(g), s.a);
}

// ---------- 曲线：用一张 1×N 的查找表图像，R/G/B 三个通道各一条曲线 ----------
float4 curvesKernel(sampler src, sampler lut, float n) {
    float4 s = src.sample(src.coord());
    float3 g = clamp(enc(s.rgb), 0.0, 1.0) * (n - 1.0) + 0.5;
    float r = lut.sample(lut.transform(float2(g.r, 0.5))).r;
    float gg = lut.sample(lut.transform(float2(g.g, 0.5))).g;
    float bb = lut.sample(lut.transform(float2(g.b, 0.5))).b;
    return outp(dec(float3(r, gg, bb)), s.a);
}

// ---------- HSL 分色 / 黑白混合器 ----------
// 8 个色带：红 橙 黄 绿 青 蓝 紫 洋红。像素的色相落在两个色带中心之间时线性插值。
float4 hslKernel(sample_t s, float4 h1, float4 h2, float4 s1, float4 s2, float4 l1, float4 l2, float mono) {
    float3 g = enc(s.rgb);
    float3 hsv = rgb2hsv(g);
    float hue = hsv.x * 360.0;
    float cen[9] = {0.0, 30.0, 60.0, 120.0, 180.0, 240.0, 280.0, 320.0, 360.0};
    float hv[9] = {h1.x, h1.y, h1.z, h1.w, h2.x, h2.y, h2.z, h2.w, h1.x};
    float sv[9] = {s1.x, s1.y, s1.z, s1.w, s2.x, s2.y, s2.z, s2.w, s1.x};
    float lv[9] = {l1.x, l1.y, l1.z, l1.w, l2.x, l2.y, l2.z, l2.w, l1.x};
    float dh = 0.0, ds = 0.0, dl = 0.0;
    for (int i = 0; i < 8; i++) {
        if (hue >= cen[i] && hue <= cen[i + 1]) {
            float t = (hue - cen[i]) / (cen[i + 1] - cen[i]);
            dh = mix(hv[i], hv[i + 1], t);
            ds = mix(sv[i], sv[i + 1], t);
            dl = mix(lv[i], lv[i + 1], t);
        }
    }
    float w = smoothstep(0.03, 0.22, hsv.y);
    if (mono > 0.5) {
        float L = luma(g) * (1.0 + dl * w * 0.9);
        return outp(dec(float3(L)), s.a);
    }
    hsv.x = fract(hsv.x + dh / 12.0 + 1.0);
    float3 c = hsv2rgb(hsv);
    float L = luma(c);
    c = L + (c - L) * (1.0 + ds);
    c *= 1.0 + dl * w * 0.6;
    return outp(dec(c), s.a);
}

// ---------- 色彩分级（阴影 / 中间调 / 高光分别着色） ----------
// sh/mid/hi: rgb = 零亮度的色偏向量, a = 亮度偏移；bb = 平衡, 混合, 褪色
float4 gradeKernel(sample_t s, float4 sh, float4 mid, float4 hi, float4 bb) {
    float3 g = enc(s.rgb);
    g = mix(g, g * 0.80 + 0.11, bb.z);
    float L = clamp(luma(g), 0.0, 1.0);
    float sft = bb.x * 0.2;
    float ws = 1.0 - smoothstep(0.0, 0.33 + 0.34 * bb.y + sft, L);
    float wh = smoothstep(0.67 - 0.34 * bb.y + sft, 1.0, L);
    float wm = clamp(1.0 - ws - wh, 0.0, 1.0);
    g += sh.rgb * ws + mid.rgb * wm + hi.rgb * wh;
    g *= exp2(sh.a * ws + mid.a * wm + hi.a * wh);
    return outp(dec(g), s.a);
}

// ---------- 纹理 / 清晰度：按亮度做两种半径的局部反差增强 ----------
float4 detailKernel(sample_t s, sample_t bs, sample_t bl, float2 p) {
    float3 g = enc(s.rgb);
    float L = luma(g);
    float Ls = luma(enc(bs.rgb));
    float Ll = luma(enc(bl.rgb));
    float m = clamp(1.0 - pow(abs(2.0 * clamp(L, 0.0, 1.0) - 1.0), 2.0), 0.0, 1.0);
    float nL = L + (p.x * (L - Ls) * 1.6 + p.y * (L - Ll) * 1.2) * mix(0.35, 1.0, m);
    float ratio = clamp(max(nL, 0.0) / max(L, 1.0e-4), 0.35, 3.0);
    return outp(dec(g * ratio), s.a);
}

// ---------- 去雾（暗通道近似） ----------
float4 minChannelKernel(sample_t s) {
    float m = min(min(s.r, s.g), s.b);
    return float4(m, m, m, 1.0);
}

float4 dehazeKernel(sample_t s, sample_t d, float amt) {
    float3 c = s.rgb;
    if (amt >= 0.0) {
        float t = max(1.0 - amt * 0.85 * clamp(d.r, 0.0, 1.0), 0.12);
        c = (c - 1.0) / t + 1.0;
    } else {
        c = mix(c, float3(0.8), -amt * 0.5);
    }
    return outp(max(c, 0.0), s.a);
}

// ---------- 暗角：rect = 中心 x,y, 半宽, 半高；p = 数量, 中点, 羽化, 圆度 ----------
float4 vignetteKernel(sample_t s, float4 rect, float4 p, destination dest) {
    float2 d = dest.coord() - rect.xy;
    float de = length(d / rect.zw) / 1.41421356;
    float dc = length(d) / length(rect.zw);
    float dist = mix(de, dc, p.w);
    float v = smoothstep(p.y - p.z * 0.5, p.y + p.z * 0.5 + 1.0e-3, dist);
    return outp(s.rgb * exp2(p.x * 2.5 * v), s.a);
}

// ---------- 胶片颗粒 ----------
float4 grainKernel(sample_t s, sample_t n, float amt) {
    float3 g = enc(s.rgb);
    float L = clamp(luma(g), 0.0, 1.0);
    float nz = (n.r + n.g + n.b) / 3.0 - 0.5;
    float w = 1.0 - pow(abs(2.0 * L - 1.0), 3.0);
    g += nz * amt * 0.55 * mix(0.35, 1.0, w);
    return outp(dec(g), s.a);
}

// ---------- 局部调整：按蒙版把调整后的结果混回原图 ----------
// p1 = 对比度, 高光, 阴影, 饱和度；p2 = 清晰度, 不透明度, 反相, 0
float4 localKernel(sample_t s, sample_t m, sample_t bl, float4 gain, float4 p1, float4 p2) {
    float a = clamp(m.r, 0.0, 1.0);
    if (p2.z > 0.5) { a = 1.0 - a; }
    a *= p2.y;
    float3 g = enc(max(s.rgb, 0.0) * gain.rgb);
    float L = luma(g);
    float sm = 1.0 - smoothstep(0.0, 0.55, L);
    float hm = smoothstep(0.45, 1.0, L);
    g *= exp2(p1.z * 1.3 * sm * sm + p1.y * 0.9 * hm);
    float3 x = clamp(g, 0.0, 1.0);
    float3 over = g - x;
    g = scurve(x, exp2(p1.x)) + over;
    if (p2.x != 0.0) {
        float Lc = luma(g);
        float Lb = luma(enc(max(bl.rgb, 0.0) * gain.rgb));
        float nL = Lc + p2.x * (L - Lb) * 1.2;
        g *= clamp(max(nL, 0.0) / max(Lc, 1.0e-4), 0.0, 4.0);
    }
    float L2 = luma(g);
    g = L2 + (g - L2) * (1.0 + p1.w);
    return outp(mix(s.rgb, dec(g), a), s.a);
}

// ---------- 范围蒙版 ----------
float4 lumaRangeKernel(sample_t s, float4 r) {
    float L = luma(enc(s.rgb));
    float f = max(r.z, 1.0e-3);
    float a = smoothstep(r.x - f, r.x, L) * (1.0 - smoothstep(r.y, r.y + f, L));
    return float4(a, a, a, 1.0);
}

float4 colorRangeKernel(sample_t s, float4 target, float2 tol) {
    float3 g = enc(s.rgb);
    float3 t = target.rgb;
    float Lg = luma(g), Lt = luma(t);
    float3 d = float3(g.r - Lg - (t.r - Lt), g.b - Lg - (t.b - Lt), 0.35 * (Lg - Lt));
    float a = 1.0 - smoothstep(tol.x, tol.x + max(tol.y, 1.0e-3), length(d));
    return float4(a, a, a, 1.0);
}

// ---------- 预览模式：1 溢出警告 2 伪色 3/4/5 单通道 6 亮度 ----------
float4 previewKernel(sample_t s, float mode, float2 clip) {
    float3 c = s.rgb;
    if (mode < 1.5) {
        if (clip.x > 0.5 && max(max(c.r, c.g), c.b) >= 0.995) { return outp(1.0, 0.0, 0.0, s.a); }
        if (clip.y > 0.5 && max(max(c.r, c.g), c.b) <= 0.0006) { return outp(0.0, 0.1, 1.0, s.a); }
        return s;
    }
    float3 g = enc(c);
    float L = luma(g);
    if (mode < 2.5) {
        float3 o = float3(L * 0.75);
        if (L < 0.02) { o = float3(0.45, 0.0, 0.65); }
        else if (L < 0.10) { o = float3(0.0, 0.2, 0.9); }
        else if (L < 0.20) { o = float3(0.25, 0.55, 0.95); }
        else if (L >= 0.38 && L < 0.42) { o = float3(0.2, 0.72, 0.25); }
        else if (L >= 0.52 && L < 0.58) { o = float3(0.95, 0.6, 0.66); }
        else if (L >= 0.98) { o = float3(1.0, 0.0, 0.0); }
        else if (L >= 0.90) { o = float3(1.0, 0.55, 0.1); }
        else if (L >= 0.78) { o = float3(0.95, 0.9, 0.2); }
        return outp(dec(o), s.a);
    }
    if (mode < 3.5) { return outp(float3(c.r), s.a); }
    if (mode < 4.5) { return outp(float3(c.g), s.a); }
    if (mode < 5.5) { return outp(float3(c.b), s.a); }
    return outp(dec(float3(L)), s.a);
}

// 叠加显示：蒙版红色覆盖层 / 峰值对焦。p.x > 0 时把 m 当作边缘强度并按阈值取值；p.y = 底图去色程度
float4 overlayKernel(sample_t s, sample_t m, float4 color, float2 p) {
    float a = clamp(m.r, 0.0, 1.0);
    if (p.x > 0.0) { a = smoothstep(p.x, p.x * 1.6, m.r); }
    float3 base = mix(s.rgb, float3(luma(s.rgb)) * 0.55, p.y);
    return outp(mix(base, color.rgb, a * color.a), s.a);
}

float4 edgeKernel(sampler src, destination dest) {
    float2 d = dest.coord();
    float l = luma(enc(src.sample(src.transform(d + float2(-1.0, 0.0))).rgb));
    float r = luma(enc(src.sample(src.transform(d + float2(1.0, 0.0))).rgb));
    float u = luma(enc(src.sample(src.transform(d + float2(0.0, 1.0))).rgb));
    float b = luma(enc(src.sample(src.transform(d + float2(0.0, -1.0))).rgb));
    float e = length(float2(r - l, u - b));
    return float4(e, e, e, 1.0);
}

float4 mixKernel(sample_t a, sample_t b, float t) {
    return mix(a, b, t);
}

// ---------- 镜头：桶形/枕形畸变、横向色差 ----------
float2 distortKernel(float4 c, float k, destination dest) {
    float2 p = (dest.coord() - c.xy) / c.z;
    float f = 1.0 + k * dot(p, p);
    if (k > 0.0) { f /= (1.0 + k); }
    return c.xy + p * f * c.z;
}

float4 caKernel(sampler src, float4 c, float2 k, destination dest) {
    float2 dc = dest.coord();
    float2 d = dc - c.xy;
    float4 g = src.sample(src.transform(dc));
    float r = src.sample(src.transform(c.xy + d * (1.0 + k.x))).r;
    float b = src.sample(src.transform(c.xy + d * (1.0 + k.y))).b;
    return float4(r, g.g, b, g.a);
}

// ---------- 污点修复：spot = 中心 x,y, 半径, 羽化；q = 取样偏移 x,y, 修复模式, 不透明度 ----------
// 修复模式 = 取样处的细节（高频）+ 目标处的明暗与颜色（低频，来自模糊图）
float4 spotKernel(sampler src, sampler blur, float4 spot, float4 q, destination dest) {
    // 输出的是"带透明度的补丁"（预乘 alpha）：圆外完全透明，之后用 source-over 贴回原图。
    float2 dc = dest.coord();
    float d = distance(dc, spot.xy) / spot.z;
    if (d >= 1.0) { return float4(0.0); }
    float a = (1.0 - smoothstep(1.0 - spot.w, 1.0, d)) * q.w;
    float2 sc = dc + q.xy;
    float3 c = src.sample(src.transform(sc)).rgb;
    if (q.z > 0.5) {
        c += blur.sample(blur.transform(dc)).rgb - blur.sample(blur.transform(sc)).rgb;
    }
    return float4(max(c, 0.0) * a, a);
}

}}
