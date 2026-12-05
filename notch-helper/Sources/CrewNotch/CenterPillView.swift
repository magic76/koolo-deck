import SwiftUI
import AppKit

public struct CenterPillView: View {
    @ObservedObject var viewModel: NotchViewModel
    @State private var frameIndex = 0

    private let frameCount = 6
    private let timer = Timer.publish(every: 0.25, on: .main, in: .common).autoconnect()

    public init(viewModel: NotchViewModel) {
        self.viewModel = viewModel
    }

    public var body: some View {
        HStack {
            // Left — animated sprite
            SpriteFrameView(
                spritePath: spritePath,
                frameIndex: frameIndex,
                frameCount: frameCount,
                rows: 2
            )
            .frame(width: 16, height: 16)
            .offset(y: -4)
            .opacity(viewModel.state.activeCount > 0 ? 1.0 : 0.5)

            Spacer()

            // Right — active count
            Text("×\(viewModel.state.activeCount)")
                .font(.system(size: 11, weight: .medium, design: .monospaced))
                .foregroundColor(.white.opacity(viewModel.state.activeCount > 0 ? 0.8 : 0.4))
        }
        .padding(.horizontal, 8)
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .background(
            RoundedRectangle(cornerRadius: 8)
                .fill(Color.black)
        )
        .onReceive(timer) { _ in
            if viewModel.state.activeCount > 0 {
                frameIndex = (frameIndex + 1) % frameCount
            } else {
                frameIndex = 0
            }
        }
    }

    private var spritePath: String {
        resolveSpriteSheet()
    }
}

struct SpriteFrameView: NSViewRepresentable {
    let spritePath: String
    let frameIndex: Int
    let frameCount: Int
    let rows: Int
    var row: Int = 0

    func makeNSView(context: Context) -> NSImageView {
        let view = NSImageView()
        view.imageScaling = .scaleProportionallyUpOrDown
        return view
    }

    func updateNSView(_ nsView: NSImageView, context: Context) {
        guard let sheet = NSImage(contentsOfFile: spritePath),
              let rep = sheet.representations.first else { return }

        let sheetWidth = rep.pixelsWide
        let sheetHeight = rep.pixelsHigh
        let cols = frameCount
        let frameW = sheetWidth / cols
        let frameH = sheetHeight / rows

        let col = frameIndex % cols

        let cropRect = NSRect(
            x: CGFloat(col * frameW),
            y: CGFloat(sheetHeight - (row + 1) * frameH),
            width: CGFloat(frameW),
            height: CGFloat(frameH)
        )

        let frameImage = NSImage(size: NSSize(width: frameW, height: frameH))
        frameImage.lockFocus()
        sheet.draw(
            in: NSRect(origin: .zero, size: NSSize(width: frameW, height: frameH)),
            from: cropRect,
            operation: .copy,
            fraction: 1.0
        )
        frameImage.unlockFocus()

        nsView.image = frameImage
    }
}
