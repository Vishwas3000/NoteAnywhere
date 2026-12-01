import SwiftUI

/// Help ▸ Keyboard Shortcuts: the app's own shortcuts plus every editor shortcut and Markdown trigger.
/// The editor list comes from editor/shortcuts.json, the same source the browser overlay's "?" panel uses.
struct ShortcutsView: View {
    private struct Shortcut: Decodable, Hashable {
        let keys: String
        let action: String
        var group: String?
    }

    private static let app: [Shortcut] = [
        .init(keys: "⌥⇧Space", action: "Search all notes from anywhere", group: "App"),
        .init(keys: "⌥⇧M", action: "Show or hide notes for the app (and channel or file) in front", group: "App"),
        .init(keys: "⌘N", action: "New note", group: "App"),
        .init(keys: "⇧⌘N", action: "New note for a website", group: "App"),
        .init(keys: "⌥⌘F", action: "Search all notes", group: "App"),
        .init(keys: "⌘1 / ⌘2 / ⌘3", action: "Show Notes / Calendar / Graph", group: "App"),
        .init(keys: "⌘⌫", action: "Delete the selected note", group: "App"),
        .init(keys: "⌘← / ⌘T / ⌘→", action: "Calendar: previous / today / next", group: "App"),
        .init(keys: "⌥⇧N", action: "Browser: show or hide the page's notes", group: "App"),
    ]

    private static let editor: [Shortcut] = {
        // In the app's language when the editor has it (editor/postbuild.js writes shortcuts.<language>.json).
        let language = Bundle.main.preferredLocalizations.first ?? "en"
        guard let dir = NoteEditor.editorDir, let data = (try? Data(contentsOf: dir.appendingPathComponent("shortcuts.\(language).json")))
                ?? (try? Data(contentsOf: dir.appendingPathComponent("shortcuts.json"))) else { return [] }
        return (try? JSONDecoder().decode([Shortcut].self, from: data)) ?? []
    }()

    var body: some View {
        let all = Self.app + Self.editor
        let groups = all.reduce(into: [String]()) { if !$0.contains($1.group ?? "Editor") { $0.append($1.group ?? "Editor") } }
        List {
            ForEach(groups, id: \.self) { group in
                Section(group) {
                    ForEach(all.filter { ($0.group ?? "Editor") == group }, id: \.self) { shortcut in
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
