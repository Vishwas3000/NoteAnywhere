import SwiftUI

/// Help ▸ Keyboard Shortcuts: the app's own shortcuts plus every editor shortcut and Markdown trigger.
/// The editor list comes from editor/shortcuts.json, the same source the browser overlay's "?" panel uses.
struct ShortcutsView: View {
    private struct Shortcut: Decodable, Hashable {
        let keys: String
        let action: String
        var group: String?
    }

    private static let app = String(localized: "App"), editorGroup = String(localized: "Editor")
    private static let appShortcuts: [Shortcut] = [
        .init(keys: "⌥⇧Space", action: String(localized: "Search all notes from anywhere"), group: app),
        .init(keys: "⌥⇧M", action: String(localized: "Show or hide notes for the app (and channel or file) in front"), group: app),
        .init(keys: "⌘N", action: String(localized: "New note"), group: app),
        .init(keys: "⇧⌘N", action: String(localized: "New note for a website"), group: app),
        .init(keys: "⌥⌘F", action: String(localized: "Search all notes"), group: app),
        .init(keys: "⌘1 / ⌘2 / ⌘3", action: String(localized: "Show Notes / Calendar / Graph"), group: app),
        .init(keys: "⌘⌫", action: String(localized: "Delete the selected note"), group: app),
        .init(keys: "⌘← / ⌘T / ⌘→", action: String(localized: "Calendar: previous / today / next"), group: app),
        .init(keys: "⌥⇧N", action: String(localized: "Browser: show or hide the page's notes"), group: app),
    ]

    private static let editor: [Shortcut] = {
        guard let url = NoteEditor.editorDir?.appendingPathComponent("shortcuts.json"),
              let data = try? Data(contentsOf: url) else { return [] }
        return (try? JSONDecoder().decode([Shortcut].self, from: data)) ?? []
    }()

    var body: some View {
        let all = Self.appShortcuts + Self.editor
        let groups = all.reduce(into: [String]()) { if !$0.contains($1.group ?? Self.editorGroup) { $0.append($1.group ?? Self.editorGroup) } }
        List {
            ForEach(groups, id: \.self) { group in
                Section(group) {
                    ForEach(all.filter { ($0.group ?? Self.editorGroup) == group }, id: \.self) { shortcut in
                        LabeledContent(shortcut.action) {
                            Text(shortcut.keys).font(.body.monospaced()).foregroundStyle(.secondary)
                        }
                    }
                }
            }
            if Self.editor.isEmpty {
                Text("Editor shortcuts appear here once the editor is installed.").foregroundStyle(.secondary)
            }
        }
        .frame(minWidth: 420, minHeight: 480)
    }
}
