import SwiftUI

private struct ContentHeightKey: PreferenceKey {
    static let defaultValue: CGFloat = 0
    static func reduce(value: inout CGFloat, nextValue: () -> CGFloat) {
        value = max(value, nextValue())
    }
}

public struct AutoHeightScrollView<Content: View>: View {
    private let maxHeight: CGFloat
    @ViewBuilder private let content: () -> Content
    @State private var contentHeight: CGFloat = 0

    public init(maxHeight: CGFloat, @ViewBuilder content: @escaping () -> Content) {
        self.maxHeight = maxHeight
        self.content = content
    }

    public var body: some View {
        Group {
            if contentHeight > maxHeight {
                ScrollView {
                    content()
                        .background(heightProbe)
                }
                .frame(height: maxHeight)
            } else {
                content()
                    .fixedSize(horizontal: false, vertical: true)
                    .background(heightProbe)
            }
        }
        .onPreferenceChange(ContentHeightKey.self) { contentHeight = $0 }
    }

    private var heightProbe: some View {
        GeometryReader { proxy in
            Color.clear.preference(key: ContentHeightKey.self, value: proxy.size.height)
        }
    }
}
