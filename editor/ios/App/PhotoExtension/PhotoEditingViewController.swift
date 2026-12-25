#if SHARED_PHOTO_EXTENSION_TESTS
@testable import App
#endif
import CoreImage
import Combine
import Foundation
import ImageIO
import Photos
import PhotosUI
import SwiftUI
import UIKit

@MainActor
final class PhotoExtensionEditorModel: ObservableObject {
    @Published var originalImage: UIImage?
    @Published var editedImage: UIImage?
    @Published var recipe: ClearWaterPhotoEditRecipe = ClearWaterPhotoEditRecipe()
    @Published var availableEngines: Set<ClearWaterAIEngine> = [.balanced]
    @Published var isBusy = true
    @Published var busyMessage: String? = NSLocalizedString("Opening photo…", comment: "")
    @Published var errorMessage: String?
    @Published var showSplit = true
    @Published var divider: Double = 0.5
    @Published var holdingOriginal = false
    @Published var hasUserEdits = false

    private let runner = ClearWaterCoreMLRunner()
    private var processor: ClearWaterPhotoEditProcessor?
    private var previewSource: CIImage?
    private var guideRGBA256: Data?
    private var baseAnalysis: NativeBalancedAnalysis?
    private var guidedCache: [ClearWaterAIEngine: (guided: ClearWaterGuidedField, transferredRGBA256: Data)] = [:]
    private var renderTask: Task<Void, Never>?
    private var activeRenderID = UUID()

    private let workQueue = DispatchQueue(label: "com.fishese.clearwater.photo-extension.work", qos: .userInitiated)

    init() {
        recipe = Self.defaultRecipe()
        availableEngines = runner.availableAIEngines()
    }

    func load(input: PHContentEditingInput, placeholder: UIImage?) {
        originalImage = placeholder
        editedImage = placeholder
        isBusy = true
        busyMessage = NSLocalizedString("Opening photo…", comment: "")
        errorMessage = nil

        let fullURL = input.fullSizeImageURL
        let exifOrientation = CGImagePropertyOrientation(rawValue: UInt32(max(1, input.fullSizeImageOrientation))) ?? .up
        let displayImage = input.displaySizeImage
        let savedRecipe = input.adjustmentData.flatMap(ClearWaterPhotoEditRecipe.decode(from:))
        let available = runner.availableAIEngines()
        self.availableEngines = available
        let existingProcessor = self.processor

        workQueue.async { [weak self] in
            guard let self else { return }
            do {
                let proc = try existingProcessor ?? ClearWaterPhotoEditProcessor()
                let previewCI: CIImage
                if let displayImage, let ci = CIImage(image: displayImage) {
                    previewCI = ci.oriented(forExifOrientation: Int32(Self.cgOrientation(for: displayImage.imageOrientation).rawValue))
                } else if let fullURL,
                          let source = CGImageSourceCreateWithURL(fullURL as CFURL, [kCGImageSourceShouldCache: false] as CFDictionary),
                          let thumbnail = CGImageSourceCreateThumbnailAtIndex(
                            source,
                            0,
                            [
                                kCGImageSourceCreateThumbnailFromImageAlways: true,
                                kCGImageSourceThumbnailMaxPixelSize: 1600,
                                kCGImageSourceCreateThumbnailWithTransform: false,
                                kCGImageSourceShouldCacheImmediately: true,
                            ] as CFDictionary
                          ) {
                    previewCI = CIImage(cgImage: thumbnail)
                        .oriented(forExifOrientation: Int32(exifOrientation.rawValue))
                } else {
                    throw ClearWaterPhotoEditProcessor.ProcessorError.imageReadFailed
                }

                let maxEdge = max(previewCI.extent.width, previewCI.extent.height)
                let capped = maxEdge > 1600
                    ? previewCI.transformed(by: CGAffineTransform(scaleX: 1600 / maxEdge, y: 1600 / maxEdge))
                    : previewCI
                let norm = capped.transformed(by: CGAffineTransform(translationX: -capped.extent.origin.x, y: -capped.extent.origin.y))
                let guideRGBA = try ClearWaterPhotoEditProcessor.rgba8Data(from: norm, width: 256, height: 256)
                let analysis = try NativeBalancedMath.analyse(rgba: guideRGBA, width: 256, height: 256)
                let srgb = CGColorSpace(name: CGColorSpace.sRGB)!
                let originalCG = CIContext(options: [.workingColorSpace: srgb, .outputColorSpace: srgb, .cacheIntermediates: false])
                    .createCGImage(norm, from: norm.extent, format: .RGBA8, colorSpace: srgb)
                let origUI = originalCG.map { UIImage(cgImage: $0) }

                var initialRecipe = savedRecipe ?? Self.defaultRecipe()
                if initialRecipe.engine.isAI && !available.contains(initialRecipe.engine) {
                    initialRecipe.engine = available.contains(.wwe) ? .wwe : available.contains(.fivea) ? .fivea : .balanced
                }

                DispatchQueue.main.async {
                    self.processor = proc
                    self.previewSource = norm
                    self.guideRGBA256 = guideRGBA
                    self.baseAnalysis = analysis
                    self.recipe = initialRecipe
                    if let origUI { self.originalImage = origUI }
                    self.scheduleRender(immediate: true)
                }
            } catch {
                DispatchQueue.main.async {
                    self.isBusy = false
                    self.busyMessage = nil
                    self.errorMessage = NSLocalizedString("Could not open this photo.", comment: "")
                }
            }
        }
    }

    nonisolated private static func cgOrientation(for orientation: UIImage.Orientation) -> CGImagePropertyOrientation {
        switch orientation {
        case .up: return .up
        case .down: return .down
        case .left: return .left
        case .right: return .right
        case .upMirrored: return .upMirrored
        case .downMirrored: return .downMirrored
        case .leftMirrored: return .leftMirrored
        case .rightMirrored: return .rightMirrored
        @unknown default: return .up
        }
    }

    nonisolated private static func defaultRecipe() -> ClearWaterPhotoEditRecipe {
        var recipe = ClearWaterPhotoEditRecipe()
        recipe.engine = .balanced
        return recipe
    }

    func updateRecipe(_ mutate: (inout ClearWaterPhotoEditRecipe) -> Void) {
        var next = recipe
        mutate(&next)
        if next != recipe {
            recipe = next
            hasUserEdits = true
            scheduleRender(immediate: false)
        }
    }

    func reset() {
        var next = Self.defaultRecipe()
        if !availableEngines.contains(next.engine) {
            next.engine = availableEngines.contains(.wwe) ? .wwe : availableEngines.contains(.fivea) ? .fivea : .balanced
        }
        recipe = next
        hasUserEdits = true
        scheduleRender(immediate: true)
    }

    func cancel() {
        renderTask?.cancel()
        renderTask = nil
        guidedCache.removeAll()
        runner.purgeCache()
        previewSource = nil
        guideRGBA256 = nil
    }

    private func scheduleRender(immediate: Bool) {
        renderTask?.cancel()
        let renderID = UUID()
        activeRenderID = renderID
        let snapshot = recipe
        guard let source = previewSource,
              let guideRGBA = guideRGBA256,
              let analysis = baseAnalysis,
              let proc = processor else { return }

        let needsModel = snapshot.engine.isAI && guidedCache[snapshot.engine] == nil
        if needsModel {
            isBusy = true
            busyMessage = NSLocalizedString("Applying AI colour…", comment: "")
        }

        let cachedAI = guidedCache[snapshot.engine]
        let runnerRef = self.runner
        renderTask = Task.detached(priority: .userInitiated) { [weak self] in
            guard let self else { return }
            if !immediate {
                try? await Task.sleep(nanoseconds: 35_000_000)
            }
            if Task.isCancelled { return }
            do {
                var guidedEntry = cachedAI
                if snapshot.engine.isAI && guidedEntry == nil {
                    let result = try runnerRef.run(engine: snapshot.engine, guideRGBA256: guideRGBA)
                    guidedEntry = (result.guided, result.transferredRGBA256)
                }
                if Task.isCancelled { return }
                let aiAnalysis = try guidedEntry.map {
                    try ClearWaterPhotoEditProcessor.followUpAnalysis(
                        guideRGBA: guideRGBA,
                        transferredRGBA: $0.transferredRGBA256,
                        width: ClearWaterCoreMLRunner.inputSize,
                        height: ClearWaterCoreMLRunner.inputSize,
                        strength: snapshot.strength
                    )
                }
                if Task.isCancelled { return }
                let cg = try proc.renderCGImage(
                    source: source,
                    recipe: snapshot,
                    analysis: analysis,
                    aiAnalysis: aiAnalysis,
                    guided: guidedEntry?.guided
                )
                let ui = UIImage(cgImage: cg)
                await MainActor.run {
                    guard self.activeRenderID == renderID else { return }
                    if let guidedEntry { self.guidedCache[snapshot.engine] = guidedEntry }
                    self.editedImage = ui
                    self.isBusy = false
                    self.busyMessage = nil
                    self.errorMessage = nil
                }
            } catch {
                await MainActor.run {
                    guard self.activeRenderID == renderID else { return }
                    self.isBusy = false
                    self.busyMessage = nil
                    self.errorMessage = NSLocalizedString("Could not update preview.", comment: "")
                }
            }
        }
    }

    func renderFinalOutput(for input: PHContentEditingInput) async throws -> PHContentEditingOutput {
        renderTask?.cancel()
        renderTask = nil
        guard let fullURL = input.fullSizeImageURL else {
            throw ClearWaterPhotoEditProcessor.ProcessorError.imageReadFailed
        }
        let orientation = CGImagePropertyOrientation(rawValue: UInt32(max(1, input.fullSizeImageOrientation))) ?? .up
        let snapshot = recipe
        let runnerRef = self.runner
        let existingProcessor = self.processor
        let existingGuide = self.guideRGBA256
        let existingAnalysis = self.baseAnalysis
        let cachedEntry = guidedCache[snapshot.engine]
        let output = PHContentEditingOutput(contentEditingInput: input)
        return try await withCheckedThrowingContinuation { continuation in
            workQueue.async {
                do {
                    let proc = try existingProcessor ?? ClearWaterPhotoEditProcessor()
                    let guideData: Data
                    let analysis: NativeBalancedAnalysis
                    if let existingGuide, let existingAnalysis {
                        guideData = existingGuide
                        analysis = existingAnalysis
                    } else {
                        guard let raw = CIImage(contentsOf: fullURL, options: [.applyOrientationProperty: false]) else {
                            throw ClearWaterPhotoEditProcessor.ProcessorError.imageReadFailed
                        }
                        let oriented = raw.oriented(forExifOrientation: Int32(orientation.rawValue))
                        guideData = try ClearWaterPhotoEditProcessor.rgba8Data(from: oriented, width: 256, height: 256)
                        analysis = try NativeBalancedMath.analyse(rgba: guideData, width: 256, height: 256)
                    }
                    var guidedEntry = cachedEntry
                    if snapshot.engine.isAI && guidedEntry == nil {
                        let result = try runnerRef.run(engine: snapshot.engine, guideRGBA256: guideData)
                        guidedEntry = (result.guided, result.transferredRGBA256)
                    }
                    runnerRef.purgeCache()
                    let aiAnalysis = try guidedEntry.map {
                        try ClearWaterPhotoEditProcessor.followUpAnalysis(
                            guideRGBA: guideData,
                            transferredRGBA: $0.transferredRGBA256,
                            width: ClearWaterCoreMLRunner.inputSize,
                            height: ClearWaterCoreMLRunner.inputSize,
                            strength: snapshot.strength
                        )
                    }

                    try proc.renderFullResolutionJPEG(
                        inputURL: fullURL,
                        orientation: orientation,
                        recipe: snapshot,
                        analysis: analysis,
                        aiAnalysis: aiAnalysis,
                        guided: guidedEntry?.guided,
                        outputURL: output.renderedContentURL,
                        quality: 0.95,
                        stripHeight: 256
                    )
                    output.adjustmentData = try snapshot.encodeAdjustmentData()
                    continuation.resume(returning: output)
                } catch {
                    continuation.resume(throwing: error)
                }
            }
        }
    }
}

@objc(PhotoEditingViewController)
final class PhotoEditingViewController: UIViewController, PHContentEditingController {
    private var editingInput: PHContentEditingInput?
    private let model = PhotoExtensionEditorModel()
    private var hostingController: UIHostingController<PhotoExtensionEditorView>?

    override func viewDidLoad() {
        super.viewDidLoad()
        view.backgroundColor = UIColor(red: 16/255, green: 28/255, blue: 32/255, alpha: 1)
        let host = UIHostingController(rootView: PhotoExtensionEditorView(model: model))
        addChild(host)
        host.view.translatesAutoresizingMaskIntoConstraints = false
        host.view.backgroundColor = .clear
        view.addSubview(host.view)
        NSLayoutConstraint.activate([
            // Pin to the complete controller view. Photos may extend this view
            // behind its navigation bar, and SwiftUI applies the safe areas it
            // receives itself; adding the UIKit safe-area inset here again can
            // leave a blank band in the extension on iPhone.
            host.view.topAnchor.constraint(equalTo: view.topAnchor),
            host.view.bottomAnchor.constraint(equalTo: view.bottomAnchor),
            host.view.leadingAnchor.constraint(equalTo: view.leadingAnchor),
            host.view.trailingAnchor.constraint(equalTo: view.trailingAnchor),
        ])
        host.didMove(toParent: self)
        hostingController = host
    }

    func canHandle(_ adjustmentData: PHAdjustmentData) -> Bool {
        ClearWaterPhotoEditRecipe.decode(from: adjustmentData) != nil
    }

    func startContentEditing(with contentEditingInput: PHContentEditingInput, placeholderImage: UIImage) {
        editingInput = contentEditingInput
        model.load(input: contentEditingInput, placeholder: placeholderImage)
    }

    func finishContentEditing(completionHandler: @escaping (PHContentEditingOutput?) -> Void) {
        guard let input = editingInput else {
            completionHandler(nil)
            return
        }
        model.isBusy = true
        model.busyMessage = NSLocalizedString("Saving…", comment: "")
        let editorModel = self.model
        Task { @MainActor in
            do {
                let output = try await editorModel.renderFinalOutput(for: input)
                editorModel.isBusy = false
                editorModel.busyMessage = nil
                completionHandler(output)
            } catch {
                editorModel.isBusy = false
                editorModel.busyMessage = nil
                completionHandler(nil)
            }
        }
    }

    var shouldShowCancelConfirmation: Bool {
        model.hasUserEdits
    }

    func cancelContentEditing() {
        model.cancel()
        editingInput = nil
    }
}
