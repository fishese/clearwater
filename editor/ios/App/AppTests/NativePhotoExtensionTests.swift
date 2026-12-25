import CoreGraphics
import CoreImage
import Foundation
import ImageIO
import Metal
import Photos
import UIKit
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
        let guideTransferredRGBA: String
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

    @MainActor
    func testPhotoExtensionHostFillsItsContentView() {
        let controller = PhotoEditingViewController()
        controller.additionalSafeAreaInsets = UIEdgeInsets(top: 48, left: 0, bottom: 32, right: 0)
        controller.loadViewIfNeeded()
        controller.view.frame = CGRect(x: 0, y: 0, width: 390, height: 844)
        controller.view.setNeedsLayout()
        controller.view.layoutIfNeeded()

        guard let hostView = controller.children.first?.view else {
            XCTFail("The SwiftUI host should be installed as a child controller")
            return
        }
        XCTAssertEqual(hostView.frame, controller.view.bounds)

        for attribute in [NSLayoutConstraint.Attribute.top, .bottom, .leading, .trailing] {
            XCTAssertTrue(controller.view.constraints.contains { constraint in
                (constraint.firstItem as? UIView) === hostView
                    && constraint.firstAttribute == attribute
                    && (constraint.secondItem as? UIView) === controller.view
            }, "The host should pin its \(attribute) edge to the content view despite safe area insets")
        }
    }

    @MainActor
    func testNewExtensionEditsStartBalancedAndShowLoadingState() {
        let model = PhotoExtensionEditorModel()
        XCTAssertEqual(model.recipe.engine, .balanced)
        XCTAssertTrue(model.isBusy)
        XCTAssertNotNil(model.busyMessage)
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

            let guideTransferred = try XCTUnwrap(Data(base64Encoded: fx.guideTransferredRGBA))
            let followUp = try ClearWaterPhotoEditProcessor.followUpAnalysis(
                guideRGBA: guide,
                transferredRGBA: guideTransferred,
                width: fx.guideSize,
                height: fx.guideSize,
                strength: fx.recipe.strength
            )
            for (actual, expected) in zip(
                followUp.mean + followUp.neutral + [followUp.redRatio, followUp.p05, followUp.p50, followUp.p95],
                fx.aiAnalysis.mean + fx.aiAnalysis.neutral + [fx.aiAnalysis.redRatio, fx.aiAnalysis.p05, fx.aiAnalysis.p50, fx.aiAnalysis.p95]
            ) {
                XCTAssertLessThanOrEqual(abs(actual - expected), 1e-4, "\(fx.name) follow-up analysis")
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
        var pixels = Data(count: 64 * 48 * 4)
        for i in 0..<pixels.count {
            pixels[i] = i % 4 == 3 ? 255 : UInt8((i * 13) % 256)
        }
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
        // 1:1 path (2x2 -> 2x2)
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

        // Downsampled path (16x16 -> 4x4)
        var large = Data(count: 16 * 16 * 4)
        large.withUnsafeMutableBytes { raw in
            let p = raw.bindMemory(to: UInt8.self)
            for y in 0..<16 {
                let isTop = y < 8
                for x in 0..<16 {
                    let i = (y * 16 + x) * 4
                    p[i] = isTop ? 255 : 0
                    p[i + 1] = 0
                    p[i + 2] = isTop ? 0 : 255
                    p[i + 3] = 255
                }
            }
        }
        let cgLarge = CGImage(
            width: 16, height: 16, bitsPerComponent: 8, bitsPerPixel: 32, bytesPerRow: 16 * 4, space: srgb,
            bitmapInfo: CGBitmapInfo(rawValue: CGImageAlphaInfo.last.rawValue),
            provider: CGDataProvider(data: large as CFData)!, decode: nil, shouldInterpolate: false, intent: .defaultIntent
        )!
        let scaled = try ClearWaterPhotoEditProcessor.rgba8Data(from: CIImage(cgImage: cgLarge), width: 4, height: 4)
        XCTAssertEqual(scaled.count, 64)
        // Top row (y=0) must be red; bottom row (y=3) must be blue.
        XCTAssertGreaterThan(Int(scaled[0]), 240)
        XCTAssertLessThan(Int(scaled[2]), 15)
        let bottom = 3 * 4 * 4
        XCTAssertLessThan(Int(scaled[bottom]), 15)
        XCTAssertGreaterThan(Int(scaled[bottom + 2]), 240)
    }

    func testCoreMLModelsLoadAndRunWhenBundled() throws {
        let runner = ClearWaterCoreMLRunner(bundle: Bundle(for: Self.self))
        let available = runner.availableAIEngines()
        guard available.contains(.wwe) && available.contains(.fivea) else {
            throw XCTSkip("CoreML models are generated during CI / macOS builds")
        }
        let size = ClearWaterCoreMLRunner.inputSize
        var guide = Data(count: size * size * 4)
        for i in 0..<guide.count {
            guide[i] = i % 4 == 3 ? 255 : UInt8((i / 4) % 256)
        }
        for engine in [ClearWaterAIEngine.wwe, ClearWaterAIEngine.fivea] {
            let result = try runner.run(engine: engine, guideRGBA256: guide)
            XCTAssertEqual(result.outputRGBA256.count, size * size * 4)
            XCTAssertEqual(result.transferredRGBA256.count, size * size * 4)
            XCTAssertEqual(result.guided.field.count, size * size * 3)
            XCTAssertTrue(result.guided.field.allSatisfy { $0.isFinite })
        }
    }
}
