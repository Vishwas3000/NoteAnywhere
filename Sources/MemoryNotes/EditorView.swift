import QuickLook
import SwiftUI
import WebKit

/// The shared Markdown editor (built from editor/, the same one the browser overlay uses) inside a WKWebView.
/// Falls back to a plain TextEditor if the editor files aren't in the app bundle.
struct NoteEditor: View {
    let noteID: String
    var toolbar = true  // formatting on highlighted text (no row above the note: D84); false: none
    var fontSize = 13
    var titleLine = false  // first line styled as the title, like Apple Notes
    var fit: ClosedRange<CGFloat>?  // grow with the content within this range instead of filling the space
    /// After ⌘-clicking a #tag or a date, which ask the main window to search for it or show its day.
    var showMainWindow: (() -> Void)?
    var focusIfEmpty = true  // a new note takes the cursor; off while something else (an address field) should have it
    /// Where a link to another note opens (the main window: a side peek). Without it, the main window selects that note.
    var openLink: ((String) -> Void)?
    @ObservedObject private var model = NotesModel.shared
    @ObservedObject private var lock = LockSession.shared
    @State private var contentHeight: CGFloat = 0
    @State private var openedImage: URL?  // a picture clicked in the note (D89), shown in Quick Look
    @AppStorage(DateStyle.key) private var dateFormat = ""

    static let editorDir = Bundle.main.resourceURL?.appendingPathComponent("editor")

    var body: some View {
        if model.notes.first(where: { $0.id == noteID })?.locked == true, !lock.isUnlocked {
            LockedNoteView(compact: fit != nil)
        } else if let dir = Self.editorDir, FileManager.default.fileExists(atPath: dir.appendingPathComponent("mn-editor.js").path) {
            EditorWebView(dir: dir, noteID: noteID, markdown: model.textBinding(noteID),
                          options: ["toolbar": toolbar ? "selection" as Any : false, "fontSize": fontSize, "titleLine": titleLine,
                                    "page": fit == nil, "datePattern": DateStyle.pattern, "pages": true],
                          showMainWindow: showMainWindow, openLink: openLink, openImage: { openedImage = $0 },
                          focusIfEmpty: focusIfEmpty,
                          passesScroll: fit.map { contentHeight <= $0.upperBound } ?? false) { contentHeight = $0 }
                .id("\(noteID)/\(dateFormat)")  // a fresh editor per note keeps undo history per note; new date format redraws
                .frame(height: fit.map { min(max(contentHeight, $0.lowerBound), $0.upperBound) })
                .quickLookPreview($openedImage)
        } else {
            TextEditor(text: model.textBinding(noteID)).font(.body)
        }
    }
}

/// Edit ▸ Find in Note (⌘F): opens the find bar of the note being typed in, in the front window (the main window or the
/// floating panel), else of the largest note it shows. When the note has focus, the page takes ⌘F itself before the menu.
enum FindInNote {
    @MainActor static func run() {
        guard let window = NSApp.keyWindow, let content = window.contentView else { return NSSound.beep() }
        var focused = window.firstResponder as? NSView
        while let view = focused, !(view is EditorWebView.WebView) { focused = view.superview }
        func editors(in view: NSView) -> [EditorWebView.WebView] {
            (view as? EditorWebView.WebView).map { [$0] } ?? view.subviews.flatMap(editors)
        }
        let area = { (web: NSView) in web.visibleRect.width * web.visibleRect.height }
        guard let web = (focused as? EditorWebView.WebView)
                ?? editors(in: content).filter({ !$0.isHiddenOrHasHiddenAncestor && area($0) > 0 }).max(by: { area($0) < area($1) })
        else { return NSSound.beep() }
        window.makeFirstResponder(web)
        web.evaluateJavaScript("MNHost.find()")
    }
}

private struct EditorWebView: NSViewRepresentable {
    let dir: URL
    let noteID: String
    @Binding var markdown: String
    let options: [String: Any]
    let showMainWindow: (() -> Void)?
    let openLink: ((String) -> Void)?
    let openImage: (URL) -> Void
    let focusIfEmpty: Bool
    let passesScroll: Bool
    let onHeight: (CGFloat) -> Void

    /// A web view swallows scroll gestures even when it has nothing to scroll. An editor sized to its content
    /// (the overlay's cards, search results) passes them on, so the list around it scrolls.
    final class WebView: WKWebView {
        var passesScroll = false
        override func scrollWheel(with event: NSEvent) {
            if passesScroll { nextResponder?.scrollWheel(with: event) } else { super.scrollWheel(with: event) }
        }
    }

    func makeCoordinator() -> Coordinator { Coordinator(self) }

    func makeNSView(context: Context) -> WebView {
        let config = WKWebViewConfiguration()
        config.userContentController.add(context.coordinator, name: "mn")
        config.setURLSchemeHandler(ImageScheme(), forURLScheme: NoteStore.imageScheme)
        config.writingToolsBehavior = .complete  // Apple Intelligence Writing Tools rewrite in place, like in Notes
        let web = WebView(frame: .zero, configuration: config)
        web.setValue(false, forKey: "drawsBackground")  // transparent, so the panel/window material shows through
        web.navigationDelegate = context.coordinator
        web.uiDelegate = context.coordinator
        web.loadFileURL(dir.appendingPathComponent("editor.html"), allowingReadAccessTo: dir)
        context.coordinator.web = web
        return web
    }

    func updateNSView(_ web: WebView, context: Context) {
        web.passesScroll = passesScroll
        context.coordinator.parent = self
        context.coordinator.push(markdown)  // e.g. the same note was edited in the browser
        context.coordinator.takeFocusIfRequested()  // an editor that was already showing when its note was opened
    }

    static func dismantleNSView(_ web: WebView, coordinator: Coordinator) {
        web.configuration.userContentController.removeScriptMessageHandler(forName: "mn")
    }

    final class Coordinator: NSObject, WKScriptMessageHandler, WKNavigationDelegate, WKUIDelegate {
        var parent: EditorWebView
        weak var web: WKWebView?
        private var ready = false
        private var shown: String?  // the Markdown the editor currently holds

        init(_ parent: EditorWebView) { self.parent = parent }

        private func takeFocus() {
            web?.window?.makeFirstResponder(web)
            call("focus")
        }

        func takeFocusIfRequested() {
            guard ready, NotesModel.shared.focusRequest == parent.noteID else { return }
            DispatchQueue.main.async { NotesModel.shared.focusRequest = nil }  // not during a view update
            takeFocus()
        }

        private func call(_ function: String, _ args: Any...) {
            guard let json = try? JSONSerialization.data(withJSONObject: args, options: .fragmentsAllowed),
                  let list = String(data: json, encoding: .utf8) else { return }
            web?.evaluateJavaScript("MNHost.\(function)(...\(list))")
        }

        func push(_ markdown: String) {
            guard ready, markdown != shown else { return }
            shown = markdown
            call("set", markdown)
        }

        func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage) {
            guard let body = message.body as? [String: Any], let type = body["type"] as? String else { return }
            switch type {
            case "ready":
                ready = true
                shown = parent.markdown
                call("load", parent.markdown, parent.options)
                if parent.markdown.isEmpty && parent.focusIfEmpty { takeFocus() }  // a new note: start typing right away
                takeFocusIfRequested()
            case "change":
                guard let markdown = body["markdown"] as? String else { return }
                shown = markdown
                parent.markdown = markdown
            case "ai":
                guard let id = body["id"] as? Int, let text = body["text"] as? String else { return }
                let action = (body["action"] as? String).flatMap(Assistant.Action.init(rawValue:))
                Task { @MainActor in
                    do {
                        guard let action else { throw Assistant.Failure(errorDescription: "Unknown action.") }
                        call("reply", id, try await Assistant.run(action, on: text), NSNull())
                    } catch {
                        call("reply", id, NSNull(), error.localizedDescription)
                    }
                }
            case "addPage":
                guard let id = body["id"] as? Int, let text = body["text"] as? String else { return }
                call("reply", id, NotesModel.shared.addPage(titled: text, from: parent.noteID).id, NSNull())
            case "addImage":
                guard let id = body["id"] as? Int else { return }
                do {
                    guard let data = (body["data"] as? String).flatMap({ Data(base64Encoded: $0) }) else {
                        throw NoteStore.ImageError(errorDescription: "The image data was unreadable.")
                    }
                    call("reply", id, NoteStore.imageScheme + ":" + (try NoteStore.saveImage(data, type: body["mime"] as? String ?? "")), NSNull())
                } catch {
                    call("reply", id, NSNull(), error.localizedDescription)
                }
            case "linkPreview":
                guard let id = body["id"] as? Int, let address = body["url"] as? String else { return }
                Task { @MainActor in
                    do {
                        guard let url = URL(string: address) else { throw LinkPreview.Failure(errorDescription: "That isn't a web address.") }
                        let page = try await LinkPreview.fetch(url)
                        call("reply", id, ["title": page.title, "description": page.description, "icon": page.icon, "image": page.image], NSNull())
                    } catch {
                        call("reply", id, NSNull(), error.localizedDescription)
                    }
                }
            case "findNotes":
                // Notes to link highlighted text to: titles and first lines that contain the words, newest first.
                guard let id = body["id"] as? Int else { return }
                let query = (body["query"] as? String ?? "").trimmingCharacters(in: .whitespaces)
                let found = NotesModel.shared.notes
                    .filter { $0.id != parent.noteID && !$0.locked }
                    .filter { query.isEmpty || $0.title.localizedCaseInsensitiveContains(query) || $0.preview.localizedCaseInsensitiveContains(query) }
                    .sorted { $0.updatedAt > $1.updatedAt }
                    .prefix(8)
                call("reply", id, found.map { ["id": $0.id, "title": $0.title, "preview": $0.preview] }, NSNull())
            case "findTags":
                // The "#" menu: every tag in use, most used first, then A to Z; the editor narrows them as you type.
                guard let id = body["id"] as? Int else { return }
                let counts = NotesModel.shared.notes.flatMap(\.tags).reduce(into: [String: Int]()) { $0[$1, default: 0] += 1 }
                call("reply", id, counts.sorted { ($1.value, $0.key) < ($0.value, $1.key) }.map { ["tag": $0.key, "count": $0.value] as [String: Any] }, NSNull())
            case "notePreview":
                // Lowercased here and in openNote: note:// links written before D76 hold uppercase ids.
                guard let id = body["id"] as? Int, let noteID = (body["note"] as? String)?.lowercased() else { return }
                guard let note = NotesModel.shared.notes.first(where: { $0.id == noteID }) else {
                    return call("reply", id, NSNull(), "This note was deleted.")
                }
                let preview = note.locked ? "Unlock it to read it." : String(note.preview.prefix(320))
                call("reply", id, ["title": note.title, "preview": preview], NSNull())
            case "height":
                if let value = body["value"] as? Double { parent.onHeight(value) }
            case "tag":
                guard let tag = body["tag"] as? String else { return }
                NotesModel.shared.searchRequest = "#" + tag
                parent.showMainWindow?()
            case "date":
                guard let day = body["day"] as? String else { return }
                NotesModel.shared.calendarRequest = day
                parent.showMainWindow?()
            case "openNote":
                guard let id = (body["id"] as? String)?.lowercased() else { return }
                if let openLink = parent.openLink { openLink(id) } else { NotesModel.shared.openRequest = id }
            case "openImage":  // a click on a picture (D89): the note's own in Quick Look, a web one in the browser
                guard let src = body["src"] as? String else { return }
                if let file = NoteStore.imageFile(src) { parent.openImage(file) }
                else if let url = URL(string: src), ["http", "https"].contains(url.scheme) { NSWorkspace.shared.open(url) }
                else { NSSound.beep() }  // not on this Mac yet
            default:
                break
            }
        }

        // Links open in the default browser, never inside the editor.
        func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction,
                     decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
            if action.navigationType == .linkActivated, let url = action.request.url {
                NSWorkspace.shared.open(url)
                return decisionHandler(.cancel)
            }
            decisionHandler(.allow)
        }

        // The editor opens web links with window.open; WebKit drops that without a UI delegate.
        func webView(_ webView: WKWebView, createWebViewWith configuration: WKWebViewConfiguration,
                     for action: WKNavigationAction, windowFeatures: WKWindowFeatures) -> WKWebView? {
            if let url = action.request.url { NSWorkspace.shared.open(url) }
            return nil
        }
    }
}
