#include <metal_stdlib>
using namespace metal;

struct Uniforms {
    float4 autoGains;
    float4 cameraColourR;
    float4 cameraColourG;
    float4 cameraColourB;
    float4 cameraColourEnabled;
    float4 manualGains;
    float4 controls; // strength, redMix, exposure multiplier, haze
    float4 tonal;    // highlights, shadows, contrast, vibrance
};

inline float clamp01(float x) { return clamp(x, 0.0f, 1.0f); }
inline float smooth(float lo, float hi, float x) {
    float t = clamp01((x-lo)/(hi-lo)); return t*t*(3.0f-2.0f*t);
}
inline float transfer(texture2d<float, access::read> lut, float v) {
    uint i = uint(floor(clamp01(v) * 4096.0f + 0.5f)); return lut.read(uint2(i,0)).r;
}
inline float srgb(texture2d<float, access::read> lut, float v) {
    uint i = uint(floor(clamp01(v) * 4096.0f + 0.5f)); return lut.read(uint2(i,1)).r;
}
inline float lum(float3 c) { return dot(c,float3(0.2126f,0.7152f,0.0722f)); }

kernel void clearWaterBalanced(texture2d<float, access::read> source [[texture(0)]],
                               texture2d<float, access::write> destination [[texture(1)]],
                               constant Uniforms& u [[buffer(0)]],
                               texture2d<float, access::read> lut [[texture(2)]],
                               uint2 p [[thread_position_in_grid]]) {
    if (p.x >= source.get_width() || p.y >= source.get_height()) return;
    float4 pixel = source.read(p);
    float3 c = pixel.rgb;
    float3 originalLinear = float3(transfer(lut,c.r),transfer(lut,c.g),transfer(lut,c.b));
    float3 restored;
    if (u.cameraColourEnabled.x > 0.5f) {
        float4 affineInput = float4(c, 1.0f);
        restored = clamp(float3(dot(u.cameraColourR, affineInput), dot(u.cameraColourG, affineInput), dot(u.cameraColourB, affineInput)), 0.0f, 1.0f);
    } else {
        float mx=max(c.r,max(c.g,c.b));
        float red=clamp01(c.r*u.autoGains.x+u.controls.y*max(0.0f,c.g-0.3f*c.b)*(1.0f-0.45f*smooth(0.65f,1.0f,mx)));
        restored = float3(red, c.g*u.autoGains.y, c.b*u.autoGains.z);
    }
    float3 autoLinear=float3(transfer(lut,restored.r),transfer(lut,restored.g),transfer(lut,restored.b));
    float3 blended=mix(originalLinear,autoLinear,u.controls.x);
    c=float3(srgb(lut,blended.x),srgb(lut,blended.y),srgb(lut,blended.z));
    c=clamp(c*u.manualGains.xyz,0.0f,1.0f);
    float3 linear=float3(transfer(lut,c.r),transfer(lut,c.g),transfer(lut,c.b))*u.controls.z;
    float y=lum(linear);
    float adjusted=y*(1.0f+u.tonal.x*0.65f*smooth(0.18f,0.95f,y))+u.tonal.y*0.16f*(1.0f-smooth(0.0f,0.5f,y));
    linear *= adjusted/max(y,0.00001f);
    c=float3(srgb(lut,linear.r),srgb(lut,linear.g),srgb(lut,linear.b));
    c=clamp(((c-u.controls.w)/(1.0f-u.controls.w)-0.5f)*u.tonal.z+0.5f,0.0f,1.0f);
    y=lum(c); float sat=max(c.r,max(c.g,c.b))-min(c.r,min(c.g,c.b));
    float vib=1.0f+u.tonal.w*(1.0f-sat);
    c=clamp(float3(y)+(c-float3(y))*vib,0.0f,1.0f);
    destination.write(float4(c,pixel.a),p);
}

struct PhotoEditUniforms {
    float4 autoGains;      // Balanced or follow-up gains (xyz), w = redMix
    float4 manualGains;    // neutral * warmth/tint/red multipliers (xyz), w = strength
    float4 controls;       // exposureMult, haze, highlights, shadows
    float4 tonal;          // contrast, vibrance, hasAI (>0.5), hasFollowup (>0.5)
    float4 frame;          // fullWidth, fullHeight, tileOffsetX, tileOffsetY
    float4 guidedInfo;     // guideSize, deviationLimit, lumaKeep, 0
};

inline float3 sampleRGBA(texture2d<float, access::read> tex, uint x0, uint y0, uint x1, uint y1,
                         float w00, float w01, float w10, float w11) {
    float3 c00 = tex.read(uint2(x0, y0)).rgb;
    float3 c01 = tex.read(uint2(x1, y0)).rgb;
    float3 c10 = tex.read(uint2(x0, y1)).rgb;
    float3 c11 = tex.read(uint2(x1, y1)).rgb;
    return c00 * w00 + c01 * w01 + c10 * w10 + c11 * w11;
}

inline float4 sampleRGBA4(texture2d<float, access::read> tex, uint x0, uint y0, uint x1, uint y1,
                          float w00, float w01, float w10, float w11) {
    float4 c00 = tex.read(uint2(x0, y0));
    float4 c01 = tex.read(uint2(x1, y0));
    float4 c10 = tex.read(uint2(x0, y1));
    float4 c11 = tex.read(uint2(x1, y1));
    return c00 * w00 + c01 * w01 + c10 * w10 + c11 * w11;
}

kernel void clearWaterPhotoEdit(texture2d<float, access::read> source [[texture(0)]],
                                texture2d<float, access::write> destination [[texture(1)]],
                                texture2d<float, access::read> lut [[texture(2)]],
                                texture2d<float, access::read> guidedFieldTex [[texture(3)]],
                                texture2d<float, access::read> guidedCoef0 [[texture(4)]],
                                texture2d<float, access::read> guidedCoef1 [[texture(5)]],
                                texture2d<float, access::read> guidedCoef2 [[texture(6)]],
                                constant PhotoEditUniforms& u [[buffer(0)]],
                                uint2 p [[thread_position_in_grid]]) {
    if (p.x >= source.get_width() || p.y >= source.get_height()) return;
    float4 pixel = source.read(p);
    float3 c = pixel.rgb;
    float3 originalLinear = float3(transfer(lut, c.r), transfer(lut, c.g), transfer(lut, c.b));
    float strength = u.manualGains.w;
    bool hasAI = u.tonal.z > 0.5f;
    float3 restored;
    if (hasAI) {
        float guideSize = u.guidedInfo.x;
        float maxIndex = guideSize - 1.0f;
        float fx = clamp((float(p.x) + u.frame.z + 0.5f) / u.frame.x * guideSize - 0.5f, 0.0f, maxIndex);
        float fy = clamp((float(p.y) + u.frame.w + 0.5f) / u.frame.y * guideSize - 0.5f, 0.0f, maxIndex);
        uint x0 = uint(floor(fx)), y0 = uint(floor(fy));
        uint x1 = min(uint(maxIndex), x0 + 1u), y1 = min(uint(maxIndex), y0 + 1u);
        float tx = fx - float(x0), ty = fy - float(y0);
        float w00 = (1.0f - tx) * (1.0f - ty);
        float w01 = tx * (1.0f - ty);
        float w10 = (1.0f - tx) * ty;
        float w11 = tx * ty;
        float3 bilinear = sampleRGBA(guidedFieldTex, x0, y0, x1, y1, w00, w01, w10, w11);
        float4 r0 = sampleRGBA4(guidedCoef0, x0, y0, x1, y1, w00, w01, w10, w11);
        float4 r1 = sampleRGBA4(guidedCoef1, x0, y0, x1, y1, w00, w01, w10, w11);
        float4 r2 = sampleRGBA4(guidedCoef2, x0, y0, x1, y1, w00, w01, w10, w11);
        float3 guided = float3(dot(r0.xyz, c) + r0.w,
                               dot(r1.xyz, c) + r1.w,
                               dot(r2.xyz, c) + r2.w);
        float3 delta = guided - bilinear;
        float lumaAdjust = lum(delta) * u.guidedInfo.z;
        float dev = u.guidedInfo.y;
        float3 mixed = bilinear + clamp(delta + lumaAdjust, -dev, dev);
        restored = clamp(c + mixed, 0.0f, 1.0f);
    } else {
        float mx = max(c.r, max(c.g, c.b));
        float red = clamp01(c.r * u.autoGains.x + u.autoGains.w * max(0.0f, c.g - 0.3f * c.b) * (1.0f - 0.45f * smooth(0.65f, 1.0f, mx)));
        restored = float3(red, c.g * u.autoGains.y, c.b * u.autoGains.z);
    }
    float3 autoLinear = float3(transfer(lut, restored.r), transfer(lut, restored.g), transfer(lut, restored.b));
    float3 blended = mix(originalLinear, autoLinear, strength);
    c = float3(srgb(lut, blended.x), srgb(lut, blended.y), srgb(lut, blended.z));
    if (hasAI && u.tonal.w > 0.5f) {
        float mx = max(c.r, max(c.g, c.b));
        c.r = clamp01(c.r * u.autoGains.x + u.autoGains.w * max(0.0f, c.g - 0.3f * c.b) * (1.0f - 0.45f * smooth(0.65f, 1.0f, mx)));
        c.g = clamp01(c.g * u.autoGains.y);
        c.b = clamp01(c.b * u.autoGains.z);
    }
    c = clamp(c * u.manualGains.xyz, 0.0f, 1.0f);
    float3 linear = float3(transfer(lut, c.r), transfer(lut, c.g), transfer(lut, c.b)) * u.controls.x;
    float y = lum(linear);
    float adjusted = y * (1.0f + u.controls.z * 0.65f * smooth(0.18f, 0.95f, y)) + u.controls.w * 0.16f * (1.0f - smooth(0.0f, 0.5f, y));
    linear *= adjusted / max(y, 0.00001f);
    c = float3(srgb(lut, linear.x), srgb(lut, linear.y), srgb(lut, linear.z));
    c = clamp(((c - u.controls.y) / (1.0f - u.controls.y) - 0.5f) * u.tonal.x + 0.5f, 0.0f, 1.0f);
    y = lum(c);
    float sat = max(c.r, max(c.g, c.b)) - min(c.r, min(c.g, c.b));
    float vib = 1.0f + u.tonal.y * (1.0f - sat);
    c = clamp(float3(y) + (c - float3(y)) * vib, 0.0f, 1.0f);
    destination.write(float4(c, pixel.a), p);
}
