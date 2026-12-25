import Foundation

/// Exact Swift port of editor/src/core/neural-field.ts.
/// Transfers a low-resolution RGB residual without discarding full-resolution detail.
struct ClearWaterGuidedField {
    static let defaultRadius = 2
    static let defaultEps: Double = 1e-4
    static let lumaScale: Float = 0.5
    static let deviationLimit: Float = 0.12

    /// Low-res additive sRGB residual (size * size * 3 floats).
    let field: [Float]
    /// 12 coefficients per low-res pixel: 3x3 colour matrix row-major, then 3 biases.
    let coef: [Float]
    let size: Int

    enum GuidedError: Error {
        case invalidDimensions
        case invalidBufferSize
    }

    private static func reflectIndex(_ index: Int, length: Int) -> Int {
        var i = index
        while i < 0 || i >= length {
            i = i < 0 ? -i - 1 : 2 * length - i - 1
        }
        return i
    }

    private static func boxMean(_ source: [Float], size: Int, radius: Int) -> [Float] {
        var temp = [Float](repeating: 0, count: size * size)
        var out = [Float](repeating: 0, count: size * size)
        let scale = 1.0 / Double(2 * radius + 1)
        for y in 0..<size {
            let row = y * size
            for x in 0..<size {
                var sum = 0.0
                for d in -radius...radius {
                    sum += Double(source[row + reflectIndex(x + d, length: size)])
                }
                temp[row + x] = Float(sum * scale)
            }
        }
        for y in 0..<size {
            for x in 0..<size {
                var sum = 0.0
                for d in -radius...radius {
                    sum += Double(temp[reflectIndex(y + d, length: size) * size + x])
                }
                out[y * size + x] = Float(sum * scale)
            }
        }
        return out
    }

    private static func product(_ lhs: [Float], _ rhs: [Float]) -> [Float] {
        var out = [Float](repeating: 0, count: lhs.count)
        for i in 0..<lhs.count { out[i] = Float(Double(lhs[i]) * Double(rhs[i])) }
        return out
    }

    static func prepare(
        guideRGBA: Data,
        field: [Float],
        size: Int = 256,
        radius: Int = defaultRadius,
        eps: Double = defaultEps
    ) throws -> ClearWaterGuidedField {
        guard size > 0 else { throw GuidedError.invalidDimensions }
        let count = size * size
        guard guideRGBA.count == count * 4, field.count == count * 3 else {
            throw GuidedError.invalidBufferSize
        }

        var guideChannels = [[Float]](repeating: [Float](repeating: 0, count: count), count: 3)
        guideRGBA.withUnsafeBytes { raw in
            let p = raw.bindMemory(to: UInt8.self)
            for i in 0..<count {
                guideChannels[0][i] = Float(Double(p[i * 4]) / 255.0)
                guideChannels[1][i] = Float(Double(p[i * 4 + 1]) / 255.0)
                guideChannels[2][i] = Float(Double(p[i * 4 + 2]) / 255.0)
            }
        }
        var fieldChannels = [[Float]](repeating: [Float](repeating: 0, count: count), count: 3)
        for i in 0..<count {
            fieldChannels[0][i] = field[i * 3]
            fieldChannels[1][i] = field[i * 3 + 1]
            fieldChannels[2][i] = field[i * 3 + 2]
        }

        let meanGuide = guideChannels.map { boxMean($0, size: size, radius: radius) }
        let cov00 = boxMean(product(guideChannels[0], guideChannels[0]), size: size, radius: radius)
        let cov01 = boxMean(product(guideChannels[0], guideChannels[1]), size: size, radius: radius)
        let cov02 = boxMean(product(guideChannels[0], guideChannels[2]), size: size, radius: radius)
        let cov11 = boxMean(product(guideChannels[1], guideChannels[1]), size: size, radius: radius)
        let cov12 = boxMean(product(guideChannels[1], guideChannels[2]), size: size, radius: radius)
        let cov22 = boxMean(product(guideChannels[2], guideChannels[2]), size: size, radius: radius)

        var slopes = [[Float]](repeating: [Float](repeating: 0, count: count), count: 9)
        var bias = [[Float]](repeating: [Float](repeating: 0, count: count), count: 3)

        for ch in 0..<3 {
            let meanField = boxMean(fieldChannels[ch], size: size, radius: radius)
            let cross0 = boxMean(product(guideChannels[0], fieldChannels[ch]), size: size, radius: radius)
            let cross1 = boxMean(product(guideChannels[1], fieldChannels[ch]), size: size, radius: radius)
            let cross2 = boxMean(product(guideChannels[2], fieldChannels[ch]), size: size, radius: radius)
            for px in 0..<count {
                let m0 = Double(meanGuide[0][px]), m1 = Double(meanGuide[1][px]), m2 = Double(meanGuide[2][px])
                let c00 = Double(cov00[px]), c01 = Double(cov01[px]), c02 = Double(cov02[px])
                let c11 = Double(cov11[px]), c12 = Double(cov12[px]), c22 = Double(cov22[px])
                let mf = Double(meanField[px])
                let s00 = c00 - m0 * m0 + eps
                let s01 = c01 - m0 * m1
                let s02 = c02 - m0 * m2
                let s11 = c11 - m1 * m1 + eps
                let s12 = c12 - m1 * m2
                let s22 = c22 - m2 * m2 + eps
                let v0 = Double(cross0[px]) - m0 * mf
                let v1 = Double(cross1[px]) - m1 * mf
                let v2 = Double(cross2[px]) - m2 * mf
                let i00 = s11 * s22 - s12 * s12
                let i01 = s02 * s12 - s01 * s22
                let i02 = s01 * s12 - s02 * s11
                let i11 = s00 * s22 - s02 * s02
                let i12 = s01 * s02 - s00 * s12
                let i22 = s00 * s11 - s01 * s01
                let invDet = 1.0 / (s00 * i00 + s01 * i01 + s02 * i02)
                let a0 = (i00 * v0 + i01 * v1 + i02 * v2) * invDet
                let a1 = (i01 * v0 + i11 * v1 + i12 * v2) * invDet
                let a2 = (i02 * v0 + i12 * v1 + i22 * v2) * invDet
                slopes[ch * 3][px] = Float(a0)
                slopes[ch * 3 + 1][px] = Float(a1)
                slopes[ch * 3 + 2][px] = Float(a2)
                bias[ch][px] = Float(mf - a0 * m0 - a1 * m1 - a2 * m2)
            }
        }

        let averaged = (slopes + bias).map { boxMean($0, size: size, radius: radius) }
        var coef = [Float](repeating: 0, count: count * 12)
        for px in 0..<count {
            let base = px * 12
            for k in 0..<12 { coef[base + k] = averaged[k][px] }
        }
        return ClearWaterGuidedField(field: field, coef: coef, size: size)
    }

    static func transferCPU(
        inputRGBA: Data,
        width: Int,
        height: Int,
        guided: ClearWaterGuidedField,
        offsetY: Int = 0,
        fullHeight: Int? = nil,
        offsetX: Int = 0,
        fullWidth: Int? = nil
    ) throws -> Data {
        guard width > 0, height > 0 else { throw GuidedError.invalidDimensions }
        guard inputRGBA.count == width * height * 4 else { throw GuidedError.invalidBufferSize }
        let totalW = fullWidth ?? width
        let totalH = fullHeight ?? height
        let size = guided.size
        let maxIdx = size - 1
        let lumaKeep: Float = lumaScale - 1.0
        let dev = deviationLimit

        var out = Data(count: inputRGBA.count)
        inputRGBA.withUnsafeBytes { srcRaw in
            out.withUnsafeMutableBytes { dstRaw in
                let src = srcRaw.bindMemory(to: UInt8.self)
                let dst = dstRaw.bindMemory(to: UInt8.self)
                for y in 0..<height {
                    let fy = max(0, min(Float(maxIdx), (Float(y + offsetY) + 0.5) / Float(totalH) * Float(size) - 0.5))
                    let y0 = Int(floor(fy)), y1 = min(maxIdx, y0 + 1), ty = fy - Float(y0)
                    let omy = 1.0 - ty
                    for x in 0..<width {
                        let fx = max(0, min(Float(maxIdx), (Float(x + offsetX) + 0.5) / Float(totalW) * Float(size) - 0.5))
                        let x0 = Int(floor(fx)), x1 = min(maxIdx, x0 + 1), tx = fx - Float(x0)
                        let omx = 1.0 - tx
                        let w00 = omx * omy, w01 = tx * omy, w10 = omx * ty, w11 = tx * ty
                        let p00 = y0 * size + x0, p01 = y0 * size + x1, p10 = y1 * size + x0, p11 = y1 * size + x1
                        let c00 = p00 * 12, c01 = p01 * 12, c10 = p10 * 12, c11 = p11 * 12
                        var s = [Float](repeating: 0, count: 12)
                        for k in 0..<12 {
                            s[k] = guided.coef[c00 + k] * w00 + guided.coef[c01 + k] * w01 + guided.coef[c10 + k] * w10 + guided.coef[c11 + k] * w11
                        }
                        let i = (y * width + x) * 4
                        let r = Float(src[i]) / 255.0, g = Float(src[i + 1]) / 255.0, b = Float(src[i + 2]) / 255.0
                        let f00 = p00 * 3, f01 = p01 * 3, f10 = p10 * 3, f11 = p11 * 3
                        let b0 = guided.field[f00] * w00 + guided.field[f01] * w01 + guided.field[f10] * w10 + guided.field[f11] * w11
                        let b1 = guided.field[f00 + 1] * w00 + guided.field[f01 + 1] * w01 + guided.field[f10 + 1] * w10 + guided.field[f11 + 1] * w11
                        let b2 = guided.field[f00 + 2] * w00 + guided.field[f01 + 2] * w01 + guided.field[f10 + 2] * w10 + guided.field[f11 + 2] * w11
                        let g0 = s[0] * r + s[1] * g + s[2] * b + s[9]
                        let g1 = s[3] * r + s[4] * g + s[5] * b + s[10]
                        let g2 = s[6] * r + s[7] * g + s[8] * b + s[11]
                        let lumaAdjust = (0.2126 * (g0 - b0) + 0.7152 * (g1 - b1) + 0.0722 * (g2 - b2)) * lumaKeep
                        let m0 = b0 + max(-dev, min(dev, g0 + lumaAdjust - b0))
                        let m1 = b1 + max(-dev, min(dev, g1 + lumaAdjust - b1))
                        let m2 = b2 + max(-dev, min(dev, g2 + lumaAdjust - b2))
                        dst[i] = UInt8(max(0, min(255, (Float(src[i]) + m0 * 255.0).rounded())))
                        dst[i + 1] = UInt8(max(0, min(255, (Float(src[i + 1]) + m1 * 255.0).rounded())))
                        dst[i + 2] = UInt8(max(0, min(255, (Float(src[i + 2]) + m2 * 255.0).rounded())))
                        dst[i + 3] = src[i + 3]
                    }
                }
            }
        }
        return out
    }
}
