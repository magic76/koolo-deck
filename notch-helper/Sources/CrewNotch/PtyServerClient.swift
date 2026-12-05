import Foundation

public final class PtyServerClient: NSObject, URLSessionWebSocketDelegate, @unchecked Sendable {
    private let url: URL
    private var webSocketTask: URLSessionWebSocketTask?
    private var session: URLSession?
    private var reconnectTimer: Timer?
    private var receivedCrewState = false

    public var onStateUpdate: ((CrewState) -> Void)?
    public var onPermissionsUpdate: (([PermissionRequest]) -> Void)?
    public var onTaskComplete: ((_ worker: String, _ status: String, _ summary: String?) -> Void)?

    public init(url: URL) {
        self.url = url
        super.init()
    }

    public func connect() {
        let session = URLSession(configuration: .default, delegate: self, delegateQueue: .main)
        self.session = session
        self.receivedCrewState = false
        let task = session.webSocketTask(with: url)
        self.webSocketTask = task
        task.resume()
        listen()
        // observer_init is sent in didOpenWithProtocol once the socket is
        // actually open. Sending here too was a race (task not yet open) that
        // dropped the first init frame, leaving notch/pet without roles.
    }

    public func disconnect() {
        reconnectTimer?.invalidate()
        webSocketTask?.cancel(with: .goingAway, reason: nil)
        webSocketTask = nil
    }

    private func sendIdentify() {
        let msg = """
        {"type":"observer_init"}
        """
        webSocketTask?.send(.string(msg)) { _ in }
    }

    private func listen() {
        webSocketTask?.receive { [weak self] result in
            guard let self else { return }
            switch result {
            case .success(let message):
                self.handleMessage(message)
                self.listen()
            case .failure:
                self.scheduleReconnect()
            }
        }
    }

    private func handleMessage(_ message: URLSessionWebSocketTask.Message) {
        guard case .string(let text) = message,
              let data = text.data(using: .utf8) else { return }

        do {
            if let json = try JSONSerialization.jsonObject(with: data) as? [String: Any],
               let type = json["type"] as? String {
                if type == "crew_state" {
                    self.receivedCrewState = true
                    let state = parseCrewState(json)
                    onStateUpdate?(state)
                    let perms = parsePermissions(json)
                    if !perms.isEmpty || true { onPermissionsUpdate?(perms) }
                } else if type == "task_completion" {
                    let worker = json["worker"] as? String ?? ""
                    let status = json["status"] as? String ?? "done"
                    let summary = json["summary"] as? String
                    if !worker.isEmpty { onTaskComplete?(worker, status, summary) }
                }
            }
        } catch {}
    }

    private func parseCrewState(_ json: [String: Any]) -> CrewState {
        guard let roles = json["roles"] as? [[String: Any]] else {
            return CrewState(roles: [])
        }
        let parsed = roles.compactMap { r -> RoleState? in
            guard let name = r["name"] as? String else { return nil }
            let statusStr = r["status"] as? String ?? "idle"
            let idle = r["idleSeconds"] as? Int ?? 0
            let task = r["taskSummary"] as? String
            let status: RoleStatus = switch statusStr {
            case "running": .running
            case "dispatched": .dispatched
            case "offline": .offline
            default: .idle
            }
            let tool = r["currentTool"] as? String
            let toolIn = r["toolInput"] as? String
            let ctx = r["contextPercent"] as? Int
            let userP = r["userPrompt"] as? String
            let assistMsg = r["assistantMessage"] as? String
            let agentType = r["agentType"] as? String ?? "claude"
            return RoleState(id: name, name: name, status: status, agentType: agentType, idleSeconds: idle, taskSummary: task, currentTool: tool, toolInput: toolIn, contextPercent: ctx, userPrompt: userP, assistantMessage: assistMsg)
        }
        return CrewState(roles: parsed)
    }

    private func parsePermissions(_ json: [String: Any]) -> [PermissionRequest] {
        guard let perms = json["permissions"] as? [[String: Any]] else { return [] }
        return perms.compactMap { p -> PermissionRequest? in
            guard let id = p["id"] as? String else { return nil }
            let tool = p["tool"] as? String ?? "unknown"
            let input = p["input"] as? String ?? ""
            let role = p["role"] as? String ?? "unknown"
            let ts = p["timestamp"] as? Double ?? 0
            return PermissionRequest(id: id, tool: tool, input: input, role: role, timestamp: ts)
        }
    }

    private func scheduleReconnect() {
        DispatchQueue.main.async { [weak self] in
            self?.reconnectTimer = Timer.scheduledTimer(withTimeInterval: 3.0, repeats: false) { [weak self] _ in
                self?.connect()
            }
        }
    }

    // MARK: - URLSessionWebSocketDelegate

    public func urlSession(_ session: URLSession, webSocketTask: URLSessionWebSocketTask, didOpenWithProtocol protocol: String?) {
        sendIdentify()
        // Watchdog: if no crew_state arrives within 3s (server dropped the
        // init or dropped the broadcast), re-send observer_init. Without
        // this the client silently sits without roles until next reconnect.
        DispatchQueue.main.asyncAfter(deadline: .now() + 3) { [weak self] in
            guard let self, self.webSocketTask === webSocketTask, !self.receivedCrewState else { return }
            self.sendIdentify()
        }
    }

    public func urlSession(_ session: URLSession, webSocketTask: URLSessionWebSocketTask, didCloseWith closeCode: URLSessionWebSocketTask.CloseCode, reason: Data?) {
        scheduleReconnect()
    }

    private func requestState() {
        let msg = """
        {"type":"getCrewState"}
        """
        webSocketTask?.send(.string(msg)) { _ in }
    }
}
