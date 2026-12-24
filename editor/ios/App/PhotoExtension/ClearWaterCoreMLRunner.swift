import CoreML
import Foundation

enum ClearWaterAIEngine: String, Codable, CaseIterable, Identifiable {
    case wwe
    case fivea
    case balanced

    var id: String { rawValue }
    var isAI: Bool { self != .balanced }
    var modelResourceName: String? {
        switch self {
        case .wwe: return "WWEUIE"
        case .fivea: return "FiveAPlus"
        case .balanced: return nil
        }
    }
}

final class ClearWaterCoreMLRunner {
    static let inputSize = 256

    enum RunnerError: Error {
        case modelNotBundled(ClearWaterAIEngine)
        case invalidInputSize
        case invalidOutput
    }

    private let bundle: Bundle
    private let lock = NSLock()
    private var loaded: [ClearWaterAIEngine: MLModel] = [:]

    init(bundle: Bundle = .main) {
        self.bundle = bundle
    }

    private func modelURL(for engine: ClearWaterAIEngine) -> URL? {
        guard let name = engine.modelResourceName else { return nil }
        return bundle.url(forResource: name, withExtension: "mlmodelc", subdirectory: "Models")
            ?? bundle.url(forResource: name, withExtension: "mlmodelc")
    }

    func availableAIEngines() -> Set<ClearWaterAIEngine> {
        var result: Set<ClearWaterAIEngine> = [.balanced]
        for engine in ClearWaterAIEngine.allCases where engine.isAI {
            if modelURL(for: engine) != nil { result.insert(engine) }
        }
        return result
    }

    func purgeCache() {
        lock.lock(); defer { lock.unlock() }
        loaded.removeAll()
    }

    private func model(for engine: ClearWaterAIEngine) throws -> MLModel {
        lock.lock()
        if let existing = loaded[engine] {
            lock.unlock()
            return existing
        }
        lock.unlock()

        guard let url = modelURL(for: engine) else {
            throw RunnerError.modelNotBundled(engine)
        }
        let config = MLModelConfiguration()
        config.computeUnits = .all
        let compiled = try MLModel(contentsOf: url, configuration: config)
        lock.lock()
        loaded[engine] = compiled
        lock.unlock()
        return compiled
    }

    func run(engine: ClearWaterAIEngine, guideRGBA256: Data) throws -> (outputRGBA256: Data, transferredRGBA256: Data, guided: ClearWaterGuidedField) {
        let size = Self.inputSize
        let plane = size * size
        guard guideRGBA256.count == plane * 4 else { throw RunnerError.invalidInputSize }

        let mlModel = try model(for: engine)
        let inputArray = try MLMultiArray(shape: [1, 3, NSNumber(value: size), NSNumber(value: size)], dataType: .float32)
        let inStrides = inputArray.strides.map(\.intValue)
        guard inStrides.count == 4 else { throw RunnerError.invalidInputSize }
        let inCStride = inStrides[1]
        let inYStride = inStrides[2]
        let inXStride = inStrides[3]
        let inPtr = inputArray.dataPointer.assumingMemoryBound(to: Float.self)
        guideRGBA256.withUnsafeBytes { raw in
            let p = raw.bindMemory(to: UInt8.self)
            for y in 0..<size {
                let rowOff = y * inYStride
                let pxRow = y * size
                for x in 0..<size {
                    let p4 = (pxRow + x) * 4
                    let elem = rowOff + x * inXStride
                    inPtr[elem] = Float(p[p4]) / 255.0
                    inPtr[inCStride + elem] = Float(p[p4 + 1]) / 255.0
                    inPtr[2 * inCStride + elem] = Float(p[p4 + 2]) / 255.0
                }
            }
        }

        let inputName = mlModel.modelDescription.inputDescriptionsByName.keys.first ?? "input"
        let provider = try MLDictionaryFeatureProvider(dictionary: [inputName: MLFeatureValue(multiArray: inputArray)])
        let output = try mlModel.prediction(from: provider)
        let outputName = mlModel.modelDescription.outputDescriptionsByName.keys.first ?? "output"
        guard let outArray = output.featureValue(for: outputName)?.multiArrayValue,
              outArray.shape.map(\.intValue) == [1, 3, size, size],
              outArray.strides.count == 4 else {
            throw RunnerError.invalidOutput
        }
        let outStrides = outArray.strides.map(\.intValue)
        let oc = outStrides[1]
        let oy = outStrides[2]
        let ox = outStrides[3]

        var outputRGBA = Data(count: plane * 4)
        var field = [Float](repeating: 0, count: plane * 3)

        guideRGBA256.withUnsafeBytes { srcRaw in
            outputRGBA.withUnsafeMutableBytes { dstRaw in
                let src = srcRaw.bindMemory(to: UInt8.self)
                let dst = dstRaw.bindMemory(to: UInt8.self)
                let readValue: (Int, Int, Int) -> Float
                switch outArray.dataType {
                case .float32:
                    let ptr = outArray.dataPointer.assumingMemoryBound(to: Float.self)
                    readValue = { c, y, x in ptr[c * oc + y * oy + x * ox] }
                case .float16:
                    #if !((os(macOS) || targetEnvironment(simulator)) && arch(x86_64))
                    let ptr = outArray.dataPointer.assumingMemoryBound(to: Float16.self)
                    readValue = { c, y, x in Float(ptr[c * oc + y * oy + x * ox]) }
                    #else
                    readValue = { c, y, x in outArray[[0, NSNumber(value: c), NSNumber(value: y), NSNumber(value: x)]].floatValue }
                    #endif
                default:
                    readValue = { c, y, x in outArray[[0, NSNumber(value: c), NSNumber(value: y), NSNumber(value: x)]].floatValue }
                }
                for y in 0..<size {
                    let pxRow = y * size
                    for x in 0..<size {
                        let i = pxRow + x
                        let rawR = readValue(0, y, x)
                        let rawG = readValue(1, y, x)
                        let rawB = readValue(2, y, x)
                        let r = rawR.isFinite ? max(0, min(1, rawR)) : 0
                        let g = rawG.isFinite ? max(0, min(1, rawG)) : 0
                        let b = rawB.isFinite ? max(0, min(1, rawB)) : 0
                        let p4 = i * 4
                        dst[p4] = UInt8((r * 255.0).rounded())
                        dst[p4 + 1] = UInt8((g * 255.0).rounded())
                        dst[p4 + 2] = UInt8((b * 255.0).rounded())
                        dst[p4 + 3] = 255
                        let p3 = i * 3
                        field[p3] = r - Float(src[p4]) / 255.0
                        field[p3 + 1] = g - Float(src[p4 + 1]) / 255.0
                        field[p3 + 2] = b - Float(src[p4 + 2]) / 255.0
                    }
                }
            }
        }

        let guided = try ClearWaterGuidedField.prepare(guideRGBA: guideRGBA256, field: field, size: size)
        let transferredRGBA = try ClearWaterGuidedField.transferCPU(inputRGBA: guideRGBA256, width: size, height: size, guided: guided)
        return (outputRGBA, transferredRGBA, guided)
    }
}
