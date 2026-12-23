import CoreGraphics
import CoreImage
import Foundation
import ImageIO
import Metal
import Photos
import UniformTypeIdentifiers
import XCTest
@testable import App

final class NativePhotoExtensionTests: XCTestCase {
    private struct FixtureFile: Decodable { let cases: [Fixture] }
    private struct Fixture: Decodable {
        let name: String
        let guideSize: Int
        let fullWidth: Int
        let fullHeight: Int
        let guideRGBA: String
        let aiOutputRGBA: String
        let fieldF32: String
        let expectedCoefF32: String
        let fullRGBA: String
        let expectedNeuralBaseRGBA: String
        let expectedRenderedRGBA: String
        let analysis: NativeBalancedAnalysis
        let aiAnalysis: NativeBalancedAnalysis
        let recipe: ClearWaterPhotoEditRecipe
    }

    private func loadFixtures() throws -> [Fixture] {
        guard let url = Bundle(for: Self.self).url(forResource: "guided-field-parity-fixtures", withExtension: "json") else {
            throw XCTSkip("guided-field-parity-fixtures.json not bundled in AppTests")
        }
        return try JSONDecoder().decode(FixtureFile.self, from: Data(contentsOf: url)).cases
    }

    private func floats(fromBase64 base64: String) throws -> [Float] {
        let data = try XCTUnwrap(Data(base64Encoded: base64))
        return data.withUnsafeBytes { raw in
            Array(raw.bindMemory(to: Float.self))
        }
    }

    func testGuidedFieldMatchesTypeScriptParityFixtures() throws {
        for fx in try loadFixtures() {
            let guide = try XCTUnwrap(Data(base64Encoded: fx.guideRGBA))
            let field = try floats(fromBase64: fx.fieldF32)
            let expectedCoef = try floats(fromBase64: fx.expectedCoefF32)
            let guided = try ClearWaterGuidedField.prepare(guideRGBA: guide, field: field, size: fx.guideSize)
            XCTAssertEqual(guided.coef.count, expectedCoef.count, fx.name)
            for (actual, expected) in zip(guided.coef, expectedCoef) {
                XCTAssertLessThanOrEqual(abs(actual - expected), 1e-4, "\(fx.name) guided coef")
            }

            let full = try XCTUnwrap(Data(base64Encoded: fx.fullRGBA))
            let transferred = try ClearWaterGuidedField.transferCPU(inputRGBA: full, width: fx.fullWidth, height: fx.fullHeight, guided: guided)
            let expectedBase = try XCTUnwrap(Data(base64Encoded: fx.expectedNeuralBaseRGBA))
            XCTAssertEqual(transferred.count, expectedBase.count)
            for i in 0..<transferred.count {
                XCTAssertLessThanOrEqual(abs(Int(transferred[i]) - Int(expectedBase[i])), 1, "\(fx.name) transfer byte \(i)")
            }
        }
    }

    func testMetalPhotoEditMatchesTypeScriptAndTiledExport() throws {
        guard MTLCreateSystemDefaultDevice() != nil else { throw XCTSkip("Metal unavailable") }
        let processor = try ClearWaterPhotoEditProcessor()
        let srgb = CGColorSpace(name: CGColorSpace.sRGB)!
        for fx in try loadFixtures() {
            let guide = try XCTUnwrap(Data(base64Encoded: fx.guideRGBA))
            let field = try floats(fromBase64: fx.fieldF32)
            let guided = try ClearWaterGuidedField.prepare(guideRGBA: guide, field: field, size: fx.guideSize)
            let full = try XCTUnwrap(Data(base64Encoded: fx.fullRGBA))
            let provider = CGDataProvider(data: full as CFData)!
            let cg = CGImage(
                width: fx.fullWidth, height: fx.fullHeight, bitsPerComponent: 8, bitsPerPixel: 32,
                bytesPerRow: fx.fullWidth * 4, space: srgb,
                bitmapInfo: CGBitmapInfo(rawValue: CGImageAlphaInfo.last.rawValue),
                provider: provider, decode: nil, shouldInterpolate: false, intent: .defaultIntent
            )!
            let source = CIImage(cgImage: cg)
            let expected = try XCTUnwrap(Data(base64Encoded: fx.expectedRenderedRGBA))
            let tiled = try processor.renderTiledRGBA8(
                source: source, recipe: fx.recipe, analysis: fx.analysis,
                aiAnalysis: fx.aiAnalysis, guided: guided, stripHeight: 7
            )
            XCTAssertEqual(tiled.rgba.count, expected.count)
            for i in 0..<expected.count where i % 4 != 3 {
                XCTAssertLessThanOrEqual(abs(Int(tiled.rgba[i]) - Int(expected[i])), 3, "\(fx.name) tile byte \(i)")
            }
            let fullRender = try processor.renderTiledRGBA8(
                source: source, recipe: fx.recipe, analysis: fx.analysis,
                aiAnalysis: fx.aiAnalysis, guided: guided, stripHeight: fx.fullHeight
            )
            for i in 0..<fullRender.rgba.count {
                XCTAssertLessThanOrEqual(abs(Int(fullRender.rgba[i]) - Int(tiled.rgba[i])), 1, "\(fx.name) strip-vs-full byte \(i)")
            }
        }
    }

    func testAdjustmentDataRoundtripAndValidation() throws {
        var recipe = ClearWaterPhotoEditRecipe()
        recipe.engine = .fivea
        recipe.strength = 0.65
        recipe.balancedAfterAIEnabled = true
        recipe.balancedAfterAIStrength = 0.4
        recipe.manual.warmth = 18
        recipe.manual.exposure = -0.35
        let data = try recipe.encodeAdjustmentData()
        XCTAssertEqual(ClearWaterPhotoEditRecipe.decode(from: data), recipe)

        let wrongID = PHAdjustmentData(formatIdentifier: "com.example.other", formatVersion: "1", data: data.data)
        XCTAssertNil(ClearWaterPhotoEditRecipe.decode(from: wrongID))

        var invalid = recipe
        invalid.strength = 1.5
        let badData = try PHAdjustmentData(formatIdentifier: ClearWaterPhotoEditRecipe.formatIdentifier,
                                           formatVersion: ClearWaterPhotoEditRecipe.formatVersion,
                                           data: JSONEncoder().encode(invalid))
        XCTAssertNil(ClearWaterPhotoEditRecipe.decode(from: badData))
    }

    func testFullResolutionJPEGPerservesEXIFMetadata() throws {
        guard MTLCreateSystemDefaultDevice() != nil else { throw XCTSkip("Metal unavailable") }
        let tempDir = FileManager.default.temporaryDirectory.appendingPathComponent("cw-ext-test-\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: tempDir, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: tempDir) }

        let inputURL = tempDir.appendingPathComponent("input.jpg")
        let outputURL = tempDir.appendingPathComponent("output.jpg")
        let srgb = CGColorSpace(name: CGColorSpace.sRGB)!
        let pixels = Data((0..<(64 * 48 * 4)).map { i in i % 4 == 3 ? 255 : UInt8((i * 13) % 256) })
        let cg = CGImage(
            width: 64, height: 48, bitsPerComponent: 8, bitsPerPixel: 32, bytesPerRow: 64 * 4, space: srgb,
            bitmapInfo: CGBitmapInfo(rawValue: CGImageAlphaInfo.last.rawValue),
            provider: CGDataProvider(data: pixels as CFData)!, decode: nil, shouldInterpolate: false, intent: .defaultIntent
        )!
        let srcDest = try XCTUnwrap(CGImageDestinationCreateWithURL(inputURL as CFURL, UTType.jpeg.identifier as CFString, 1, nil))
        let srcProps: [CFString: Any] = [
            kCGImagePropertyOrientation: 6,
            kCGImagePropertyExifDictionary: [kCGImagePropertyExifUserComment: "clearwater-test"],
            kCGImagePropertyGPSDictionary: [kCGImagePropertyGPSLatitude: 22.3193, kCGImagePropertyGPSLatitudeRef: "N"],
        ]
        CGImageDestinationAddImage(srcDest, cg, srcProps as CFDictionary)
        XCTAssertTrue(CGImageDestinationFinalize(srcDest))

        let processor = try ClearWaterPhotoEditProcessor()
        var recipe = ClearWaterPhotoEditRecipe()
        recipe.engine = .balanced
        let guide = try ClearWaterPhotoEditProcessor.rgba8Data(from: CIImage(cgImage: cg), width: 64, height: 48)
        let analysis = try NativeBalancedMath.analyse(rgba: guide, width: 64, height: 48)
        try processor.renderFullResolutionJPEG(
            inputURL: inputURL, orientation: .right, recipe: recipe,
            analysis: analysis, aiAnalysis: nil, guided: nil, outputURL: outputURL, stripHeight: 16
        )

        let outSource = try XCTUnwrap(CGImageSourceCreateWithURL(outputURL as CFURL, nil))
        let meta = try XCTUnwrap(CGImageSourceCopyPropertiesAtIndex(outSource, 0, nil) as? [CFString: Any])
        XCTAssertEqual(meta[kCGImagePropertyOrientation] as? Int, 1)
        let exif = try XCTUnwrap(meta[kCGImagePropertyExifDictionary] as? [CFString: Any])
        XCTAssertEqual(exif[kCGImagePropertyExifUserComment] as? String, "clearwater-test")
        let gps = try XCTUnwrap(meta[kCGImagePropertyGPSDictionary] as? [CFString: Any])
        XCTAssertEqual(gps[kCGImagePropertyGPSLatitudeRef] as? String, "N")
    }

    func testRgba8DataIsTopDown() throws {
        let srgb = CGColorSpace(name: CGColorSpace.sRGB)!
        let pixels = Data([
            255, 0, 0, 255,   255, 0, 0, 255, // top row: red
            0, 0, 255, 255,   0, 0, 255, 255, // bottom row: blue
        ])
        let cg = CGImage(
            width: 2, height: 2, bitsPerComponent: 8, bitsPerPixel: 32, bytesPerRow: 8, space: srgb,
            bitmapInfo: CGBitmapInfo(rawValue: CGImageAlphaInfo.last.rawValue),
            provider: CGDataProvider(data: pixels as CFData)!, decode: nil, shouldInterpolate: false, intent: .defaultIntent
        )!
        let rgba = try ClearWaterPhotoEditProcessor.rgba8Data(from: CIImage(cgImage: cg), width: 2, height: 2)
        XCTAssertEqual(rgba.count, 16)
        // Row 0 must be red (visual top).
        XCTAssertGreaterThan(Int(rgba[0]), 240)
        XCTAssertLessThan(Int(rgba[2]), 15)
        // Row 1 must be blue (visual bottom).
        XCTAssertLessThan(Int(rgba[8]), 15)
        XCTAssertGreaterThan(Int(rgba[10]), 240)
    }

    func testCoreMLModelsLoadAndRunWhenBundled() throws {
        let runner = ClearWaterCoreMLRunner(bundle: Bundle(for: Self.self))
        let available = runner.availableAIEngines()
        guard available.contains(.wwe) && available.contains(.fivea) else {
            throw XCTSkip("CoreML models are generated during CI / macOS builds")
        }
        let size = ClearWaterCoreMLRunner.inputSize
        let guide = Data((0..<(size * size * 4)).map { i in i % 4 == 3 ? 255 : UInt8((i / 4) % 256) })
        for engine in [ClearWaterAIEngine.wwe, ClearWaterAIEngine.fivea] {
            let result = try runner.run(engine: engine, guideRGBA256: guide)
            XCTAssertEqual(result.outputRGBA256.count, size * size * 4)
            XCTAssertEqual(result.guided.field.count, size * size * 3)
            XCTAssertTrue(result.guided.field.allSatisfy { $0.isFinite })
        }
    }
}
