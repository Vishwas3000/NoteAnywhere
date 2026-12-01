import SwiftUI

struct SettingsView: View {
    @ObservedObject private var model = NotesModel.shared
    @ObservedObject private var sync = CloudSync.shared
    @Environment(\.openURL) private var openURL
    @State private var path: [String] = []

    var body: some View {
        NavigationStack(path: $path) {
            Form {
                Section {
                    // SyncSettingsView is a Form of its own (shared with the Mac), so it gets its own page.
                    NavigationLink(value: "sync") {
                        LabeledContent {
                            Text(syncStatus)
                        } label: {
                            Label("Sync", systemImage: "arrow.triangle.2.circlepath")
                        }
                    }
                } footer: {
                    Text("Keep notes in step with NoteAnywhere on your Mac.")
                }

                Section("Notes") { DateFormatPicker() }

                Section {
                    LabeledContent("Search Model", value: SearchIndex.hasModel ? String(localized: "Downloaded") : String(localized: "Not Yet Downloaded"))
                    LabeledContent("Apple Intelligence", value: Assistant.unavailableReason == nil ? String(localized: "Ready") : String(localized: "Not Available"))
                } header: {
                    Text("On This iPhone")
                } footer: {
                    Text(Assistant.unavailableReason.map { "Search finds notes by meaning with a small on-device model (about 90 MB), downloaded on your first search. \($0)" }
                         ?? "Search finds notes by meaning with a small on-device model (about 90 MB), downloaded on your first search. ✨ in a note rewrites text on this iPhone; nothing leaves it.")
                }

                Section {
                    Button("Open Settings") { openURL(URL(string: UIApplication.openSettingsURLString)!) }
                } header: {
                    Text("Safari")
                } footer: {
                    Text("To see page notes on websites, turn on NoteAnywhere in Settings › Apps › Safari › Extensions, then allow it on the sites you want.")
                }

                Section {
                    LabeledContent("Notes", value: model.notes.count.formatted())
                    LabeledContent("Version", value: appVersion)
                    NavigationLink(value: "feedback") { Label("Send Feedback", systemImage: "envelope") }
                } footer: {
                    Text("Report a problem or suggest an idea. It goes straight to the developer.")
                }
            }
            .navigationTitle("Settings")
            .navigationDestination(for: String.self) { page in
                if page == "feedback" { FeedbackView() } else { SyncSettingsView().navigationTitle("Sync") }
            }
            #if DEBUG
            .task { if UserDefaults.standard.bool(forKey: "openSync") { path = ["sync"] } }  // screenshots
            #endif
        }
    }

    private var syncStatus: String {
        switch sync.mode {
        case .off, .icloud: String(localized: "Off")
        case .cloud: sync.email == nil ? String(localized: "Not Signed In") : String(localized: "On")
        }
    }
}
