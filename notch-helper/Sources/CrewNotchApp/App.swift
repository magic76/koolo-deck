import AppKit
import SwiftUI
import CrewNotch

@main
struct CrewNotchApp: App {
    @NSApplicationDelegateAdaptor(AppDelegate.self) var appDelegate

    var body: some Scene {
        Settings {
            EmptyView()
        }
    }
}

final class AppDelegate: NSObject, NSApplicationDelegate {
    private var statusBarController: StatusBarController?
    private var desktopPet: DesktopPetController?
    private var wsClient: PtyServerClient?

    func applicationDidFinishLaunching(_ notification: Notification) {
        NSApp.setActivationPolicy(.accessory)

        let stateUrl = FileManager.default.homeDirectoryForCurrentUser
            .appendingPathComponent(".crew-deck/state.json")
        var petEnabled = true
        var notchEnabled = true
        if let data = try? Data(contentsOf: stateUrl),
           let json = try? JSONSerialization.jsonObject(with: data) as? [String: Any] {
            petEnabled = json["petEnabled"] as? Bool ?? true
            notchEnabled = json["notchHelperEnabled"] as? Bool ?? true
        }

        statusBarController = StatusBarController(notchEnabled: notchEnabled)

        wsClient = PtyServerClient(url: URL(string: "ws://127.0.0.1:18316")!)
        wsClient?.onStateUpdate = { [weak self] state in
            DispatchQueue.main.async {
                self?.statusBarController?.updateState(state)
            }
        }
        wsClient?.onPermissionsUpdate = { [weak self] perms in
            DispatchQueue.main.async {
                self?.statusBarController?.updatePermissions(perms)
            }
        }
        wsClient?.onTaskComplete = { [weak self] worker, status, summary in
            DispatchQueue.main.async {
                self?.statusBarController?.reportTaskComplete(worker: worker, status: status, summary: summary)
            }
        }
        wsClient?.connect()

        if petEnabled {
            desktopPet = DesktopPetController(viewModel: statusBarController!.getViewModel())
        }
    }
}
