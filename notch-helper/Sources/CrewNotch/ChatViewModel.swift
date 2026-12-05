import Foundation
import AppKit

public struct ChatMessage: Identifiable {
    public let id: Int
    public let from: String
    public let to: String
    public let content: String
    public let isUser: Bool
}

@MainActor
public final class ChatViewModel: ObservableObject {
    @Published public var messages: [ChatMessage] = []
    @Published public var roles: [String] = ["crew"]
    @Published public var selectedRole: String = "crew"
    @Published public var inputText: String = ""

    var wsClient: PtyServerClient?
    private var chatWs: URLSessionWebSocketTask?
    private var session: URLSession?
    private var msgIdCounter = 0
    private var historyLoaded = false

    public init() {}

    public func connect() {
        let session = URLSession(configuration: .default)
        self.session = session
        let task = session.webSocketTask(with: URL(string: "ws://127.0.0.1:18316")!)
        self.chatWs = task
        task.resume()

        // Identify as MCP client
        let initMsg = """
        {"type":"mcp_init"}
        """
        task.send(.string(initMsg)) { _ in }

        // Load history
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.5) { [weak self] in
            self?.loadHistory()
            self?.startPolling()
        }

        listen()
    }

    private func listen() {
        chatWs?.receive { [weak self] result in
            DispatchQueue.main.async {
                guard let self else { return }
                switch result {
                case .success(let message):
                    if case .string(let text) = message {
                        self.handleMessage(text)
                    }
                    self.listen()
                case .failure:
                    DispatchQueue.main.asyncAfter(deadline: .now() + 3) { [weak self] in
                        self?.connect()
                    }
                }
            }
        }
    }

    private func handleMessage(_ text: String) {
        guard let data = text.data(using: .utf8),
              let json = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else { return }

        // History response
        if let mcp = json["__mcp"] as? Bool, mcp,
           let id = json["id"] as? String, id == "pet-history",
           let d = json["data"] as? [String: Any],
           let msgs = d["messages"] as? [[String: Any]] {
            if !historyLoaded {
                historyLoaded = true
                for m in msgs { appendMsg(m) }
            }
        }

        // Peers response
        if let mcp = json["__mcp"] as? Bool, mcp,
           let d = json["data"] as? [String: Any],
           let peers = d["peers"] as? [[String: Any]] {
            // Filter out the virtual "user" role — it represents the
            // person themselves, not an agent. Showing it as a chat target
            // would let them send a message to themselves.
            let r = peers.compactMap { $0["role"] as? String }
                .filter { !$0.isEmpty && $0 != "user" }
            if !r.isEmpty { roles = r }
        }

        // Live agent_message
        if let type = json["type"] as? String, type == "agent_message" {
            appendMsg(json)
        }
    }

    private func appendMsg(_ json: [String: Any]) {
        let id = json["id"] as? Int ?? (msgIdCounter + 1000000)
        if messages.contains(where: { $0.id == id }) { return }
        msgIdCounter = max(msgIdCounter, id)

        let from = json["from"] as? String ?? "?"
        let to = json["to"] as? String ?? "?"
        let content = json["content"] as? String ?? json["rawContent"] as? String ?? ""
        let isUser = from == "user"

        let msg = ChatMessage(id: id, from: from, to: to, content: content, isUser: isUser)
        messages.append(msg)
        if messages.count > 500 { messages.removeFirst() }
    }

    private func loadHistory() {
        let msg = """
        {"__mcp":true,"type":"read_thread","id":"pet-history","limit":200}
        """
        chatWs?.send(.string(msg)) { _ in }
    }

    private func startPolling() {
        Timer.scheduledTimer(withTimeInterval: 2, repeats: true) { [weak self] _ in
            DispatchQueue.main.async {
                self?.pollPeers()
            }
        }
    }

    private func pollPeers() {
        let msg = """
        {"__mcp":true,"type":"get_peers","id":"pet-poll"}
        """
        chatWs?.send(.string(msg)) { _ in }
    }

    public func send() {
        let text = inputText.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !text.isEmpty else { return }
        let msg = """
        {"type":"user_chat","content":"\(text.replacingOccurrences(of: "\"", with: "\\\""))","to":"\(selectedRole)"}
        """
        chatWs?.send(.string(msg)) { _ in }
        inputText = ""
    }
}
