import Foundation
import Photos

/// Persisted edit recipe stored inside Apple Photos PHAdjustmentData.
struct ClearWaterPhotoEditRecipe: Codable, Equatable {
    static let formatIdentifier = "com.fishese.clearwater.photo-edit"
    static let formatVersion = "1"

    var version: Int = 1
    var engine: ClearWaterAIEngine = .wwe
    var strength: Double = 0.8
    var balancedAfterAIEnabled: Bool = true
    var balancedAfterAIStrength: Double = 0.3
    var hints: NativeBalancedHints = NativeBalancedHints()
    var manual: NativeBalancedAdjustments = NativeBalancedAdjustments()

    var isValid: Bool {
        func finite(_ v: Double, _ lo: Double, _ hi: Double) -> Bool { v.isFinite && v >= lo && v <= hi }
        return version == 1
            && finite(strength, 0, 1)
            && finite(balancedAfterAIStrength, 0, 1)
            && ["auto", "underwater", "surface"].contains(hints.scene)
            && ["auto", "blue", "green"].contains(hints.water)
            && ["auto", "yes", "no"].contains(hints.filter)
            && (hints.depth.map { finite($0, 0, 100) } ?? true)
            && manual.neutral.count == 3
            && manual.neutral.allSatisfy { finite($0, 0.1, 10) }
            && finite(manual.exposure, -2, 2)
            && finite(manual.warmth, -100, 100)
            && finite(manual.tint, -100, 100)
            && finite(manual.red, -100, 100)
            && finite(manual.highlights, -100, 100)
            && finite(manual.shadows, -100, 100)
            && finite(manual.contrast, -100, 100)
            && finite(manual.haze, -100, 100)
            && finite(manual.vibrance, -100, 100)
    }

    func encodeAdjustmentData() throws -> PHAdjustmentData {
        let data = try JSONEncoder().encode(self)
        return PHAdjustmentData(formatIdentifier: Self.formatIdentifier, formatVersion: Self.formatVersion, data: data)
    }

    static func decode(from adjustmentData: PHAdjustmentData) -> ClearWaterPhotoEditRecipe? {
        guard adjustmentData.formatIdentifier == formatIdentifier,
              adjustmentData.formatVersion == formatVersion,
              adjustmentData.data.count <= 32_768 else { return nil }
        guard let decoded = try? JSONDecoder().decode(ClearWaterPhotoEditRecipe.self, from: adjustmentData.data),
              decoded.isValid else { return nil }
        return decoded
    }
}
