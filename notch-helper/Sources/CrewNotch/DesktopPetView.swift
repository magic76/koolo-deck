import SwiftUI

public struct DesktopPetView: View {
    @ObservedObject var viewModel: NotchViewModel
    let onTap: () -> Void
    let onDrag: (NSSize) -> Void
    @State private var frameIndex = 0
    @State private var isDragging = false

    private let frameCount = 6
    private let timer = Timer.publish(every: 0.15, on: .main, in: .common).autoconnect()

    public var body: some View {
        SpriteFrameView(
            spritePath: resolveSpriteSheet(),
            frameIndex: frameIndex,
            frameCount: frameCount,
            rows: 2,
            row: isWorking ? 0 : 1
        )
        .frame(width: 96, height: 96)
        .opacity(isWorking ? 1.0 : 0.4)
        .onReceive(timer) { _ in
            frameIndex = (frameIndex + 1) % frameCount
        }
        .gesture(
            DragGesture()
                .onChanged { value in
                    isDragging = true
                    onDrag(NSSize(width: value.translation.width, height: value.translation.height))
                }
                .onEnded { _ in
                    isDragging = false
                }
        )
        .onTapGesture {
            if !isDragging { onTap() }
        }
    }

    private var isWorking: Bool {
        viewModel.state.activeCount > 0
    }
}
