#if SHARED_PHOTO_EXTENSION_TESTS
@testable import App
#endif
import SwiftUI

private enum ExtensionControlTab: String, CaseIterable, Identifiable {
    case restore
    case colour
    case light
    var id: String { rawValue }
    var titleKey: String {
        switch self {
        case .restore: return "Restore"
        case .colour: return "Colour"
        case .light: return "Light & clarity"
        }
    }
}

struct PhotoExtensionEditorView: View {
    @ObservedObject var model: PhotoExtensionEditorModel
    @State private var tab: ExtensionControlTab = .restore

    private let background = Color(red: 16/255, green: 28/255, blue: 32/255)
    private let panel = Color(red: 22/255, green: 42/255, blue: 43/255)
    private let accent = Color(red: 66/255, green: 184/255, blue: 152/255)

    var body: some View {
        VStack(spacing: 0) {
            previewArea
                .frame(maxWidth: .infinity, maxHeight: .infinity)
                .background(background)

            controlsTray
                .background(panel)
        }
        .background(background)
        .preferredColorScheme(.dark)
    }

    private var previewArea: some View {
        ZStack {
            if let edited = model.editedImage {
                GeometryReader { geo in
                    let fitted = fitSize(imageSize: edited.size, in: geo.size)
                    ZStack {
                        Image(uiImage: edited)
                            .resizable()
                            .scaledToFit()
                            .frame(width: fitted.width, height: fitted.height)

                        if let orig = model.originalImage, (model.holdingOriginal || model.showSplit) {
                            Image(uiImage: orig)
                                .resizable()
                                .scaledToFit()
                                .frame(width: fitted.width, height: fitted.height)
                                .mask(alignment: .leading) {
                                    Rectangle()
                                        .frame(width: model.holdingOriginal ? fitted.width : fitted.width * model.divider)
                                }
                        }

                        if model.showSplit && !model.holdingOriginal {
                            let x = fitted.width * model.divider
                            Rectangle()
                                .fill(Color.white.opacity(0.9))
                                .frame(width: 2, height: fitted.height)
                                .position(x: x, y: fitted.height / 2)
                                .allowsHitTesting(false)

                            Circle()
                                .fill(panel.opacity(0.9))
                                .overlay(Circle().stroke(Color.white.opacity(0.9), lineWidth: 1.5))
                                .overlay(
                                    Image(systemName: "arrow.left.and.right")
                                        .font(.system(size: 11, weight: .semibold))
                                        .foregroundStyle(.white)
                                )
                                .frame(width: 30, height: 30)
                                .position(x: x, y: fitted.height / 2)
                                .allowsHitTesting(false)

                            HStack {
                                cornerLabel("ORIGINAL")
                                Spacer()
                                cornerLabel("RESTORED")
                            }
                            .padding(6)
                            .frame(width: fitted.width, height: fitted.height, alignment: .top)
                            .allowsHitTesting(false)

                            Color.clear
                                .contentShape(Rectangle())
                                .frame(width: 44, height: fitted.height)
                                .position(x: x, y: fitted.height / 2)
                                .gesture(
                                    DragGesture(minimumDistance: 0, coordinateSpace: .named("previewFrame"))
                                        .onChanged { value in
                                            let next = min(1, max(0, value.location.x / max(1, fitted.width)))
                                            model.divider = next
                                        }
                                )
                        }
                    }
                    .frame(width: fitted.width, height: fitted.height)
                    .coordinateSpace(name: "previewFrame")
                    .position(x: geo.size.width / 2, y: geo.size.height / 2)
                }
                .padding(8)
            }

            if model.isBusy, let label = model.busyMessage {
                VStack(spacing: 8) {
                    ProgressView().tint(accent)
                    Text(label)
                        .font(.caption)
                        .foregroundStyle(.white)
                }
                .padding(.horizontal, 16)
                .padding(.vertical, 12)
                .background(.ultraThinMaterial, in: RoundedRectangle(cornerRadius: 12))
            }

            if let error = model.errorMessage {
                Text(error)
                    .font(.caption)
                    .foregroundStyle(.white)
                    .padding(.horizontal, 12)
                    .padding(.vertical, 8)
                    .background(Color.red.opacity(0.8), in: RoundedRectangle(cornerRadius: 8))
                    .padding(.bottom, 52)
                    .frame(maxHeight: .infinity, alignment: .bottom)
            }

            HStack(spacing: 10) {
                Button {
                    model.showSplit.toggle()
                } label: {
                    Label(NSLocalizedString("Compare", comment: ""), systemImage: "square.split.2x1")
                        .font(.caption.weight(.medium))
                }
                .buttonStyle(.bordered)
                .tint(model.showSplit ? accent : .white.opacity(0.7))

                Text(NSLocalizedString("Hold for original", comment: ""))
                    .font(.caption.weight(.medium))
                    .padding(.horizontal, 12)
                    .padding(.vertical, 6)
                    .background((model.holdingOriginal ? accent : Color.black.opacity(0.45)), in: Capsule())
                    .foregroundStyle(.white)
                    .onLongPressGesture(minimumDuration: 0, maximumDistance: 50, pressing: { pressing in
                        model.holdingOriginal = pressing
                    }, perform: {})

                Button {
                    model.reset()
                } label: {
                    Image(systemName: "arrow.counterclockwise")
                        .font(.caption.weight(.semibold))
                }
                .accessibilityLabel(NSLocalizedString("Reset", comment: ""))
                .buttonStyle(.bordered)
                .tint(.white.opacity(0.85))
            }
            .padding(.bottom, 8)
            .frame(maxHeight: .infinity, alignment: .bottom)
        }
    }

    private var controlsTray: some View {
        VStack(spacing: 10) {
            Picker("", selection: $tab) {
                ForEach(ExtensionControlTab.allCases) { item in
                    Text(NSLocalizedString(item.titleKey, comment: "")).tag(item)
                }
            }
            .pickerStyle(.segmented)
            .padding(.horizontal, 12)
            .padding(.top, 10)

            ScrollView {
                VStack(spacing: 12) {
                    switch tab {
                    case .restore:
                        restoreControls
                    case .colour:
                        colourControls
                    case .light:
                        lightControls
                    }
                }
                .padding(.horizontal, 14)
                .padding(.bottom, 12)
            }
            .frame(maxHeight: 210)
        }
    }

    private var restoreControls: some View {
        VStack(spacing: 12) {
            Picker(NSLocalizedString("Correction engine", comment: ""), selection: Binding(
                get: { model.recipe.engine },
                set: { engine in
                    guard model.availableEngines.contains(engine) else { return }
                    model.updateRecipe { $0.engine = engine }
                }
            )) {
                if model.availableEngines.contains(.wwe) { Text("WWE-UIE").tag(ClearWaterAIEngine.wwe) }
                if model.availableEngines.contains(.fivea) { Text("Five A+").tag(ClearWaterAIEngine.fivea) }
                Text(NSLocalizedString("Balanced", comment: "")).tag(ClearWaterAIEngine.balanced)
            }
            .pickerStyle(.segmented)

            sliderRow(
                title: NSLocalizedString("Restoration strength", comment: ""),
                value: Binding(
                    get: { model.recipe.strength * 100 },
                    set: { value in model.updateRecipe { $0.strength = value / 100 } }
                ),
                range: 0...100,
                defaultValue: 80,
                unit: "%"
            )

            if model.recipe.engine.isAI {
                Toggle(isOn: Binding(
                    get: { model.recipe.balancedAfterAIEnabled },
                    set: { enabled in model.updateRecipe { $0.balancedAfterAIEnabled = enabled } }
                )) {
                    Text(NSLocalizedString("Balanced after AI", comment: ""))
                        .font(.subheadline)
                }
                .tint(accent)

                if model.recipe.balancedAfterAIEnabled {
                    sliderRow(
                        title: NSLocalizedString("Balanced after AI strength", comment: ""),
                        value: Binding(
                            get: { model.recipe.balancedAfterAIStrength * 100 },
                            set: { value in model.updateRecipe { $0.balancedAfterAIStrength = value / 100 } }
                        ),
                        range: 0...100,
                        defaultValue: 30,
                        unit: "%"
                    )
                }
            }
        }
    }

    private var colourControls: some View {
        VStack(spacing: 10) {
            sliderRow(
                title: NSLocalizedString("Warmth", comment: ""),
                value: Binding(get: { model.recipe.manual.warmth }, set: { v in model.updateRecipe { $0.manual.warmth = v } }),
                range: -100...100, defaultValue: 0
            )
            sliderRow(
                title: NSLocalizedString("Green / magenta", comment: ""),
                value: Binding(get: { model.recipe.manual.tint }, set: { v in model.updateRecipe { $0.manual.tint = v } }),
                range: -100...100, defaultValue: 0
            )
            sliderRow(
                title: NSLocalizedString("Red correction", comment: ""),
                value: Binding(get: { model.recipe.manual.red }, set: { v in model.updateRecipe { $0.manual.red = v } }),
                range: -100...100, defaultValue: 0
            )
            sliderRow(
                title: NSLocalizedString("Vibrance", comment: ""),
                value: Binding(get: { model.recipe.manual.vibrance }, set: { v in model.updateRecipe { $0.manual.vibrance = v } }),
                range: -100...100, defaultValue: 0
            )
        }
    }

    private var lightControls: some View {
        VStack(spacing: 10) {
            sliderRow(
                title: NSLocalizedString("Exposure", comment: ""),
                value: Binding(get: { model.recipe.manual.exposure }, set: { v in model.updateRecipe { $0.manual.exposure = v } }),
                range: -2...2, defaultValue: 0, step: 0.05, unit: " EV", decimals: 2
            )
            sliderRow(
                title: NSLocalizedString("Highlights", comment: ""),
                value: Binding(get: { model.recipe.manual.highlights }, set: { v in model.updateRecipe { $0.manual.highlights = v } }),
                range: -100...100, defaultValue: 0
            )
            sliderRow(
                title: NSLocalizedString("Shadows", comment: ""),
                value: Binding(get: { model.recipe.manual.shadows }, set: { v in model.updateRecipe { $0.manual.shadows = v } }),
                range: -100...100, defaultValue: 0
            )
            sliderRow(
                title: NSLocalizedString("Contrast", comment: ""),
                value: Binding(get: { model.recipe.manual.contrast }, set: { v in model.updateRecipe { $0.manual.contrast = v } }),
                range: -100...100, defaultValue: 0
            )
            sliderRow(
                title: NSLocalizedString("Haze reduction", comment: ""),
                value: Binding(get: { model.recipe.manual.haze }, set: { v in model.updateRecipe { $0.manual.haze = v } }),
                range: -100...100, defaultValue: 0
            )
        }
    }

    private func sliderRow(
        title: String,
        value: Binding<Double>,
        range: ClosedRange<Double>,
        defaultValue: Double,
        step: Double = 1,
        unit: String = "",
        decimals: Int = 0
    ) -> some View {
        VStack(spacing: 3) {
            HStack {
                Text(title)
                    .font(.caption)
                    .foregroundStyle(.white.opacity(0.9))
                Spacer()
                Text(formatValue(value.wrappedValue, range: range, unit: unit, decimals: decimals))
                    .font(.caption.monospacedDigit())
                    .foregroundStyle(accent)
            }
            .contentShape(Rectangle())
            .onTapGesture(count: 2) {
                value.wrappedValue = defaultValue
            }
            Slider(value: value, in: range, step: step)
                .tint(accent)
        }
    }

    private func formatValue(_ value: Double, range: ClosedRange<Double>, unit: String, decimals: Int) -> String {
        let snapped = abs(value) < pow(10.0, Double(-decimals)) * 0.5 ? 0.0 : value
        let sign = range.lowerBound < 0 && snapped > 0 ? "+" : ""
        return "\(sign)\(String(format: "%.\(decimals)f", snapped))\(unit)"
    }

    private func cornerLabel(_ key: String) -> some View {
        Text(NSLocalizedString(key, comment: ""))
            .font(.system(size: 10, weight: .semibold))
            .tracking(0.6)
            .padding(.horizontal, 6)
            .padding(.vertical, 3)
            .background(Color.black.opacity(0.55), in: RoundedRectangle(cornerRadius: 4))
            .foregroundStyle(.white)
    }

    private func fitSize(imageSize: CGSize, in bounds: CGSize) -> CGSize {
        guard imageSize.width > 0, imageSize.height > 0, bounds.width > 0, bounds.height > 0 else { return bounds }
        let ratio = min(bounds.width / imageSize.width, bounds.height / imageSize.height)
        return CGSize(width: imageSize.width * ratio, height: imageSize.height * ratio)
    }
}
