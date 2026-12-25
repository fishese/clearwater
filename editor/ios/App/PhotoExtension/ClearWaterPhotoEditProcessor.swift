import CoreGraphics
import CoreImage
import CoreVideo
import Foundation
import ImageIO
import Metal
import UniformTypeIdentifiers

/// Metal-backed renderer shared by the iOS Photo Editing Extension and AppTests.
final class ClearWaterPhotoEditProcessor {
    enum ProcessorError: Error {
        case metalUnavailable
        case kernelUnavailable
        case imageReadFailed
        case imageWriteFailed
        case missingGuidedField
        case unsupportedBuffer
    }

    private struct Uniforms {
        var autoGains: SIMD4<Float>
        var manualGains: SIMD4<Float>
        var controls: SIMD4<Float>
        var tonal: SIMD4<Float>
        var frame: SIMD4<Float>
        var guidedInfo: SIMD4<Float>
    }

    private let device: MTLDevice
    private let queue: MTLCommandQueue
    private let pipeline: MTLComputePipelineState
    private let textureCache: CVMetalTextureCache
    private let context: CIContext
    private let lutTexture: MTLTexture
    private let dummyTexture: MTLTexture
    private let srgbSpace = CGColorSpace(name: CGColorSpace.sRGB)!
    private let renderLock = NSLock()

    private struct GuidedTextures {
        let field: MTLTexture
        let coef0: MTLTexture
        let coef1: MTLTexture
        let coef2: MTLTexture
        let size: Int
    }

    init() throws {
        guard let device = MTLCreateSystemDefaultDevice(), let queue = device.makeCommandQueue() else {
            throw ProcessorError.metalUnavailable
        }
        guard let library = (try? device.makeDefaultLibrary(bundle: Bundle(for: ClearWaterPhotoEditProcessor.self))) ?? device.makeDefaultLibrary(),
              let function = library.makeFunction(name: "clearWaterPhotoEdit") else {
            throw ProcessorError.kernelUnavailable
        }
        let linearValues = (0...4096).map { i -> Float in
            let v = Double(i) / 4096
            return Float(v <= 0.04045 ? v / 12.92 : pow((v + 0.055) / 1.055, 2.4))
        }
        let srgbValues = (0...4096).map { i -> Float in
            let v = Double(i) / 4096
            return Float(v <= 0.0031308 ? 12.92 * v : 1.055 * pow(v, 1 / 2.4) - 0.055)
        }
        let lutDesc = MTLTextureDescriptor.texture2DDescriptor(pixelFormat: .r32Float, width: 4097, height: 2, mipmapped: false)
        lutDesc.storageMode = .shared; lutDesc.usage = .shaderRead
        guard let lutTexture = device.makeTexture(descriptor: lutDesc) else { throw ProcessorError.kernelUnavailable }
        linearValues.withUnsafeBytes {
            lutTexture.replace(region: MTLRegionMake2D(0, 0, 4097, 1), mipmapLevel: 0, withBytes: $0.baseAddress!, bytesPerRow: 4097 * MemoryLayout<Float>.size)
        }
        srgbValues.withUnsafeBytes {
            lutTexture.replace(region: MTLRegionMake2D(0, 1, 4097, 1), mipmapLevel: 0, withBytes: $0.baseAddress!, bytesPerRow: 4097 * MemoryLayout<Float>.size)
        }
        let dummyDesc = MTLTextureDescriptor.texture2DDescriptor(pixelFormat: .rgba32Float, width: 1, height: 1, mipmapped: false)
        dummyDesc.storageMode = .shared; dummyDesc.usage = .shaderRead
        guard let dummyTexture = device.makeTexture(descriptor: dummyDesc) else { throw ProcessorError.kernelUnavailable }
        let zero: [Float] = [0, 0, 0, 0]
        zero.withUnsafeBytes { dummyTexture.replace(region: MTLRegionMake2D(0, 0, 1, 1), mipmapLevel: 0, withBytes: $0.baseAddress!, bytesPerRow: 16) }

        pipeline = try device.makeComputePipelineState(function: function)
        var cache: CVMetalTextureCache?
        guard CVMetalTextureCacheCreate(kCFAllocatorDefault, nil, device, nil, &cache) == kCVReturnSuccess,
              let cache else { throw ProcessorError.metalUnavailable }
        self.device = device
        self.queue = queue
        self.textureCache = cache
        self.lutTexture = lutTexture
        self.dummyTexture = dummyTexture
        self.context = CIContext(mtlDevice: device, options: [
            .workingColorSpace: srgbSpace,
            .outputColorSpace: srgbSpace,
            .cacheIntermediates: false,
        ])
    }

    private func makeGuidedTextures(_ guided: ClearWaterGuidedField) throws -> GuidedTextures {
        let size = guided.size
        let count = size * size
        func makeTex(_ data: [Float]) throws -> MTLTexture {
            let desc = MTLTextureDescriptor.texture2DDescriptor(pixelFormat: .rgba32Float, width: size, height: size, mipmapped: false)
            desc.storageMode = .shared; desc.usage = .shaderRead
            guard let tex = device.makeTexture(descriptor: desc) else { throw ProcessorError.unsupportedBuffer }
            data.withUnsafeBytes {
                tex.replace(region: MTLRegionMake2D(0, 0, size, size), mipmapLevel: 0, withBytes: $0.baseAddress!, bytesPerRow: size * 16)
            }
            return tex
        }
        var fieldRGBA = [Float](repeating: 0, count: count * 4)
        var c0 = [Float](repeating: 0, count: count * 4)
        var c1 = [Float](repeating: 0, count: count * 4)
        var c2 = [Float](repeating: 0, count: count * 4)
        for p in 0..<count {
            let p3 = p * 3, p4 = p * 4, p12 = p * 12
            fieldRGBA[p4] = guided.field[p3]; fieldRGBA[p4 + 1] = guided.field[p3 + 1]; fieldRGBA[p4 + 2] = guided.field[p3 + 2]
            c0[p4] = guided.coef[p12];     c0[p4 + 1] = guided.coef[p12 + 1]; c0[p4 + 2] = guided.coef[p12 + 2]; c0[p4 + 3] = guided.coef[p12 + 9]
            c1[p4] = guided.coef[p12 + 3]; c1[p4 + 1] = guided.coef[p12 + 4]; c1[p4 + 2] = guided.coef[p12 + 5]; c1[p4 + 3] = guided.coef[p12 + 10]
            c2[p4] = guided.coef[p12 + 6]; c2[p4 + 1] = guided.coef[p12 + 7]; c2[p4 + 2] = guided.coef[p12 + 8]; c2[p4 + 3] = guided.coef[p12 + 11]
        }
        return GuidedTextures(field: try makeTex(fieldRGBA), coef0: try makeTex(c0), coef1: try makeTex(c1), coef2: try makeTex(c2), size: size)
    }

    private func buildUniforms(
        recipe: ClearWaterPhotoEditRecipe,
        analysis: NativeBalancedAnalysis,
        aiAnalysis: NativeBalancedAnalysis?,
        fullSize: CGSize,
        tileOrigin: CGPoint,
        guideSize: Int
    ) -> Uniforms {
        func clamp(_ v: Double, _ lo: Double, _ hi: Double) -> Double { min(hi, max(lo, v)) }
        let hasAI = recipe.engine.isAI
        let s = clamp(recipe.strength, 0, 1)
        let m = recipe.manual
        let warmth = m.warmth / 100, tint = m.tint / 100
        let manualGains = SIMD4<Float>(
            Float(m.neutral[0] * pow(2, warmth * 0.45 + m.red / 100 * 0.8)),
            Float(m.neutral[1] * pow(2, -tint * 0.4)),
            Float(m.neutral[2] * pow(2, -warmth * 0.45)),
            Float(s)
        )
        let exposure = pow(2, m.exposure)
        let autoBase = NativeBalancedMath.suggest(analysis: hasAI ? (aiAnalysis ?? analysis) : analysis, hints: recipe.hints)
        let followStrength = hasAI && recipe.balancedAfterAIEnabled ? clamp(recipe.balancedAfterAIStrength, 0, 1) : 0
        let hasFollowup = followStrength > 0

        let gains: SIMD4<Float>
        let haze: Double
        let highlights: Double
        if hasAI {
            if hasFollowup {
                gains = SIMD4<Float>(
                    Float(1 + (autoBase.gains[0] - 1) * followStrength),
                    Float(1 + (autoBase.gains[1] - 1) * followStrength),
                    Float(1 + (autoBase.gains[2] - 1) * followStrength),
                    Float(autoBase.redMix * followStrength)
                )
            } else {
                gains = SIMD4<Float>(1, 1, 1, 0)
            }
            haze = clamp(autoBase.haze * followStrength + m.haze / 100 * 0.12, -0.1, 0.18)
            highlights = clamp(m.highlights / 100 + autoBase.highlights * followStrength, -1, 1)
        } else {
            gains = SIMD4<Float>(Float(autoBase.gains[0]), Float(autoBase.gains[1]), Float(autoBase.gains[2]), Float(autoBase.redMix))
            haze = clamp(autoBase.haze * s + m.haze / 100 * 0.12, -0.1, 0.18)
            highlights = clamp(m.highlights / 100 + autoBase.highlights * s, -1, 1)
        }
        return Uniforms(
            autoGains: gains,
            manualGains: manualGains,
            controls: SIMD4<Float>(Float(exposure), Float(haze), Float(highlights), Float(m.shadows / 100)),
            tonal: SIMD4<Float>(Float(1 + m.contrast / 100 * 0.65), Float(m.vibrance / 100 * 0.8), hasAI ? 1 : 0, hasFollowup ? 1 : 0),
            frame: SIMD4<Float>(Float(fullSize.width), Float(fullSize.height), Float(tileOrigin.x), Float(tileOrigin.y)),
            guidedInfo: SIMD4<Float>(Float(max(1, guideSize)), ClearWaterGuidedField.deviationLimit, ClearWaterGuidedField.lumaScale - 1, 0)
        )
    }

    private func makePixelBuffer(width: Int, height: Int) throws -> CVPixelBuffer {
        var buffer: CVPixelBuffer?
        let attrs: [String: Any] = [
            kCVPixelBufferPixelFormatTypeKey as String: kCVPixelFormatType_32BGRA,
            kCVPixelBufferWidthKey as String: width,
            kCVPixelBufferHeightKey as String: height,
            kCVPixelBufferIOSurfacePropertiesKey as String: [:],
            kCVPixelBufferMetalCompatibilityKey as String: true,
        ]
        guard CVPixelBufferCreate(kCFAllocatorDefault, width, height, kCVPixelFormatType_32BGRA, attrs as CFDictionary, &buffer) == kCVReturnSuccess,
              let buffer else { throw ProcessorError.unsupportedBuffer }
        return buffer
    }

    private func setSRGBAttachments(_ buffer: CVPixelBuffer) {
        CVBufferSetAttachment(buffer, kCVImageBufferColorPrimariesKey, kCVImageBufferColorPrimaries_ITU_R_709_2, .shouldPropagate)
        CVBufferSetAttachment(buffer, kCVImageBufferTransferFunctionKey, kCVImageBufferTransferFunction_sRGB, .shouldPropagate)
    }

    private func dispatchTile(
        source: CVPixelBuffer,
        destination: CVPixelBuffer,
        width: Int,
        height: Int,
        uniforms: Uniforms,
        guidedTex: GuidedTextures?
    ) throws {
        var srcRef: CVMetalTexture?; var dstRef: CVMetalTexture?
        guard CVMetalTextureCacheCreateTextureFromImage(kCFAllocatorDefault, textureCache, source, nil, .bgra8Unorm, width, height, 0, &srcRef) == kCVReturnSuccess,
              CVMetalTextureCacheCreateTextureFromImage(kCFAllocatorDefault, textureCache, destination, nil, .bgra8Unorm, width, height, 0, &dstRef) == kCVReturnSuccess,
              let src = srcRef.flatMap(CVMetalTextureGetTexture),
              let dst = dstRef.flatMap(CVMetalTextureGetTexture),
              let command = queue.makeCommandBuffer(),
              let encoder = command.makeComputeCommandEncoder() else {
            throw ProcessorError.unsupportedBuffer
        }
        var u = uniforms
        encoder.setComputePipelineState(pipeline)
        encoder.setTexture(src, index: 0)
        encoder.setTexture(dst, index: 1)
        encoder.setTexture(lutTexture, index: 2)
        encoder.setTexture(guidedTex?.field ?? dummyTexture, index: 3)
        encoder.setTexture(guidedTex?.coef0 ?? dummyTexture, index: 4)
        encoder.setTexture(guidedTex?.coef1 ?? dummyTexture, index: 5)
        encoder.setTexture(guidedTex?.coef2 ?? dummyTexture, index: 6)
        encoder.setBytes(&u, length: MemoryLayout<Uniforms>.stride, index: 0)
        let w = pipeline.threadExecutionWidth, h = max(1, pipeline.maxTotalThreadsPerThreadgroup / w)
        encoder.dispatchThreads(MTLSize(width: width, height: height, depth: 1), threadsPerThreadgroup: MTLSize(width: w, height: h, depth: 1))
        encoder.endEncoding()
        command.commit()
        command.waitUntilCompleted()
        if let error = command.error { throw error }
        CVMetalTextureCacheFlush(textureCache, 0)
    }

    func renderCGImage(
        source: CIImage,
        recipe: ClearWaterPhotoEditRecipe,
        analysis: NativeBalancedAnalysis,
        aiAnalysis: NativeBalancedAnalysis?,
        guided: ClearWaterGuidedField?
    ) throws -> CGImage {
        renderLock.lock(); defer { renderLock.unlock() }
        if recipe.engine.isAI && guided == nil { throw ProcessorError.missingGuidedField }
        let normalized = source.transformed(by: CGAffineTransform(translationX: -source.extent.origin.x, y: -source.extent.origin.y))
        let width = Int(normalized.extent.width.rounded()), height = Int(normalized.extent.height.rounded())
        guard width > 0, height > 0 else { throw ProcessorError.imageReadFailed }
        let input = try makePixelBuffer(width: width, height: height)
        let output = try makePixelBuffer(width: width, height: height)
        context.render(normalized, to: input, bounds: CGRect(x: 0, y: 0, width: width, height: height), colorSpace: srgbSpace)
        setSRGBAttachments(input); setSRGBAttachments(output)
        let tex = try guided.map(makeGuidedTextures)
        let uniforms = buildUniforms(recipe: recipe, analysis: analysis, aiAnalysis: aiAnalysis,
                                     fullSize: CGSize(width: width, height: height), tileOrigin: .zero, guideSize: guided?.size ?? 1)
        try dispatchTile(source: input, destination: output, width: width, height: height, uniforms: uniforms, guidedTex: tex)
        let outImage = CIImage(cvPixelBuffer: output, options: [.colorSpace: srgbSpace])
        guard let cgImage = context.createCGImage(outImage, from: CGRect(x: 0, y: 0, width: width, height: height), format: .RGBA8, colorSpace: srgbSpace) else {
            throw ProcessorError.imageWriteFailed
        }
        return cgImage
    }

    func renderTiledRGBA8(
        source: CIImage,
        recipe: ClearWaterPhotoEditRecipe,
        analysis: NativeBalancedAnalysis,
        aiAnalysis: NativeBalancedAnalysis?,
        guided: ClearWaterGuidedField?,
        stripHeight: Int = 512
    ) throws -> (rgba: Data, width: Int, height: Int) {
        renderLock.lock(); defer { renderLock.unlock() }
        if recipe.engine.isAI && guided == nil { throw ProcessorError.missingGuidedField }
        let normalized = source.transformed(by: CGAffineTransform(translationX: -source.extent.origin.x, y: -source.extent.origin.y))
        let width = Int(normalized.extent.width.rounded()), height = Int(normalized.extent.height.rounded())
        guard width > 0, height > 0 else { throw ProcessorError.imageReadFailed }
        let tex = try guided.map(makeGuidedTextures)
        var rgba = Data(count: width * height * 4)
        let rowStride = width * 4
        var y = 0
        while y < height {
            try autoreleasepool {
                let h = min(stripHeight, height - y)
                let input = try makePixelBuffer(width: width, height: h)
                let output = try makePixelBuffer(width: width, height: h)
                // Core Image uses bottom-left origin; Metal/TS tile origin uses top-left origin.
                let ciOriginY = height - y - h
                let rect = CGRect(x: 0, y: ciOriginY, width: width, height: h)
                let stripImage = normalized
                    .cropped(to: rect)
                    .transformed(by: CGAffineTransform(translationX: 0, y: -CGFloat(ciOriginY)))
                context.render(stripImage, to: input, bounds: CGRect(x: 0, y: 0, width: width, height: h), colorSpace: srgbSpace)
                setSRGBAttachments(input); setSRGBAttachments(output)
                let uniforms = buildUniforms(recipe: recipe, analysis: analysis, aiAnalysis: aiAnalysis,
                                             fullSize: CGSize(width: width, height: height),
                                             tileOrigin: CGPoint(x: 0, y: y), guideSize: guided?.size ?? 1)
                try dispatchTile(source: input, destination: output, width: width, height: h, uniforms: uniforms, guidedTex: tex)
                CVPixelBufferLockBaseAddress(output, .readOnly)
                defer { CVPixelBufferUnlockBaseAddress(output, .readOnly) }
                let base = CVPixelBufferGetBaseAddress(output)!.assumingMemoryBound(to: UInt8.self)
                let bpr = CVPixelBufferGetBytesPerRow(output)
                rgba.withUnsafeMutableBytes { dstRaw in
                    let dst = dstRaw.bindMemory(to: UInt8.self)
                    for row in 0..<h {
                        let dstOffset = (y + row) * rowStride
                        let srcOffset = row * bpr
                        for col in 0..<width {
                            let sp = srcOffset + col * 4
                            let dp = dstOffset + col * 4
                            dst[dp] = base[sp + 2]
                            dst[dp + 1] = base[sp + 1]
                            dst[dp + 2] = base[sp]
                            dst[dp + 3] = base[sp + 3]
                        }
                    }
                }
            }
            y += stripHeight
        }
        return (rgba, width, height)
    }

    func renderFullResolutionJPEG(
        inputURL: URL,
        orientation: CGImagePropertyOrientation,
        recipe: ClearWaterPhotoEditRecipe,
        analysis: NativeBalancedAnalysis,
        aiAnalysis: NativeBalancedAnalysis?,
        guided: ClearWaterGuidedField?,
        outputURL: URL,
        quality: CGFloat = 0.95,
        stripHeight: Int = 512
    ) throws {
        guard let source = CIImage(contentsOf: inputURL, options: [.applyOrientationProperty: false]) else {
            throw ProcessorError.imageReadFailed
        }
        let oriented = source.oriented(forExifOrientation: Int32(orientation.rawValue))
        let rendered = try renderTiledRGBA8(source: oriented, recipe: recipe, analysis: analysis, aiAnalysis: aiAnalysis, guided: guided, stripHeight: stripHeight)
        let provider = CGDataProvider(data: rendered.rgba as CFData)!
        guard let cgImage = CGImage(
            width: rendered.width, height: rendered.height,
            bitsPerComponent: 8, bitsPerPixel: 32, bytesPerRow: rendered.width * 4,
            space: srgbSpace,
            bitmapInfo: CGBitmapInfo(rawValue: CGImageAlphaInfo.noneSkipLast.rawValue),
            provider: provider, decode: nil, shouldInterpolate: false, intent: .defaultIntent
        ) else { throw ProcessorError.imageWriteFailed }

        var properties: [CFString: Any] = [
            kCGImageDestinationLossyCompressionQuality: quality,
            kCGImagePropertyOrientation: 1,
        ]
        if let imageSource = CGImageSourceCreateWithURL(inputURL as CFURL, nil),
           let rawMeta = CGImageSourceCopyPropertiesAtIndex(imageSource, 0, nil) as? [CFString: Any] {
            for (k, v) in rawMeta {
                if k == kCGImagePropertyOrientation || k == kCGImagePropertyPixelWidth || k == kCGImagePropertyPixelHeight { continue }
                if k == kCGImagePropertyTIFFDictionary, var tiff = v as? [CFString: Any] {
                    tiff.removeValue(forKey: kCGImagePropertyTIFFOrientation)
                    properties[k] = tiff
                } else {
                    properties[k] = v
                }
            }
        }

        guard let destination = CGImageDestinationCreateWithURL(outputURL as CFURL, UTType.jpeg.identifier as CFString, 1, nil) else {
            throw ProcessorError.imageWriteFailed
        }
        CGImageDestinationAddImage(destination, cgImage, properties as CFDictionary)
        guard CGImageDestinationFinalize(destination) else { throw ProcessorError.imageWriteFailed }
    }

    private static let srgbTable: [Float] = (0...4096).map { i in
        let v = Double(i) / 4096.0
        return Float(v <= 0.0031308 ? 12.92 * v : 1.055 * pow(v, 1.0 / 2.4) - 0.055)
    }
    private static let linearTable: [Float] = (0...4096).map { i in
        let v = Double(i) / 4096.0
        return Float(v <= 0.04045 ? v / 12.92 : pow((v + 0.055) / 1.055, 2.4))
    }
    private static let linearByByte: [Float] = (0..<256).map { i in
        let idx = Int((Double(i) / 255.0 * 4096.0).rounded())
        return linearTable[idx]
    }

    /// Matches processor.worker.ts balancedFollowUp: blend the 256×256 guided base
    /// at `strength` in linear sRGB, encode back to sRGB bytes, then run analyse().
    static func followUpAnalysis(
        guideRGBA: Data,
        transferredRGBA: Data,
        width: Int,
        height: Int,
        strength: Double
    ) throws -> NativeBalancedAnalysis {
        guard width > 0, height > 0, guideRGBA.count == width * height * 4, transferredRGBA.count == guideRGBA.count else {
            throw ProcessorError.unsupportedBuffer
        }
        let s = min(1.0, max(0.0, strength))
        let invS = 1.0 - s
        var blended = Data(count: guideRGBA.count)
        guideRGBA.withUnsafeBytes { gRaw in
            transferredRGBA.withUnsafeBytes { tRaw in
                blended.withUnsafeMutableBytes { outRaw in
                    let g = gRaw.bindMemory(to: UInt8.self)
                    let t = tRaw.bindMemory(to: UInt8.self)
                    let out = outRaw.bindMemory(to: UInt8.self)
                    let count = width * height
                    func encodeLikeRenderer(_ linearValue: Double) -> UInt8 {
                        let firstIndex = Int((linearValue * 4096.0).rounded(.toNearestOrAwayFromZero))
                        let firstSrgb = Double(srgbTable[firstIndex])
                        // renderPixels converts the first encoded value back to
                        // linear light for exposure/highlight processing, then
                        // encodes it again even when those controls are neutral.
                        let linearIndex = Int((firstSrgb * 4096.0).rounded(.toNearestOrAwayFromZero))
                        let roundTrippedLinear = Double(linearTable[linearIndex])
                        let finalIndex = Int((roundTrippedLinear * 4096.0).rounded(.toNearestOrAwayFromZero))
                        let finalSrgb = Double(srgbTable[finalIndex])
                        let channel = Int((finalSrgb * 255.0).rounded(.toNearestOrEven))
                        return UInt8(min(255, max(0, channel)))
                    }
                    for i in 0..<count {
                        let p = i * 4
                        let rLin = Double(linearByByte[Int(g[p])]) * invS + Double(linearByByte[Int(t[p])]) * s
                        let gLin = Double(linearByByte[Int(g[p + 1])]) * invS + Double(linearByByte[Int(t[p + 1])]) * s
                        let bLin = Double(linearByByte[Int(g[p + 2])]) * invS + Double(linearByByte[Int(t[p + 2])]) * s
                        out[p] = encodeLikeRenderer(rLin)
                        out[p + 1] = encodeLikeRenderer(gLin)
                        out[p + 2] = encodeLikeRenderer(bLin)
                        out[p + 3] = g[p + 3]
                    }
                }
            }
        }
        return try NativeBalancedMath.analyse(rgba: blended, width: width, height: height)
    }

    static func rgba8Data(from image: CIImage, width: Int, height: Int, context: CIContext? = nil) throws -> Data {
        guard width > 0, height > 0 else { throw ProcessorError.imageReadFailed }
        let extent = image.extent
        guard extent.width > 0, extent.height > 0 else { throw ProcessorError.imageReadFailed }
        let srgb = CGColorSpace(name: CGColorSpace.sRGB)!
        let ctx = context ?? CIContext(options: [.workingColorSpace: srgb, .outputColorSpace: srgb, .cacheIntermediates: false])
        let norm = image.transformed(by: CGAffineTransform(translationX: -extent.origin.x, y: -extent.origin.y))
        let preScale = min(1.0, min(CGFloat(width * 4) / extent.width, CGFloat(height * 4) / extent.height))
        let interW = max(1, (extent.width * preScale).rounded())
        let interH = max(1, (extent.height * preScale).rounded())
        let interRect = CGRect(x: 0, y: 0, width: interW, height: interH)
        let prepared = preScale < 1.0
            ? norm.transformed(by: CGAffineTransform(scaleX: interW / extent.width, y: interH / extent.height)).cropped(to: interRect)
            : norm.cropped(to: CGRect(origin: .zero, size: extent.size))
        guard let cg = ctx.createCGImage(prepared, from: prepared.extent, format: .RGBA8, colorSpace: srgb) else {
            throw ProcessorError.imageReadFailed
        }
        var data = Data(count: width * height * 4)
        let targetRect = CGRect(x: 0, y: 0, width: width, height: height)
        let ok = data.withUnsafeMutableBytes { raw -> Bool in
            guard let base = raw.baseAddress,
                  let cgCtx = CGContext(
                      data: base,
                      width: width,
                      height: height,
                      bitsPerComponent: 8,
                      bytesPerRow: width * 4,
                      space: srgb,
                      bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue
                  ) else { return false }
            cgCtx.interpolationQuality = .high
            cgCtx.draw(cg, in: targetRect)
            return true
        }
        guard ok else { throw ProcessorError.imageReadFailed }
        return data
    }
}
