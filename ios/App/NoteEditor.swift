import QuickLook
import SwiftUI
import WebKit

/// The shared Markdown editor (editor/ + app/editor.html, the same one the Mac app and the browser use) in a WKWebView.
/// Falls back to a plain TextEditor if the editor files aren't in the bundle.
struct NoteEditor: View {
    let noteID: String
    var openNote: (String) -> Void = { _ in }
    @ObservedObject private var model = NotesModel.shared
    @AppStorage(DateStyle.key) private var dateFormat = ""
    @State private var openedImage: URL?  // a picture tapped in the note (D89), shown in Quick Look

    static let editorDir = Bundle.main.resourceURL?.appendingPathComponent("editor")

    var body: some View {
        if let dir = Self.editorDir, FileManager.default.fileExists(atPath: dir.appendingPathComponent("mn-editor.js").path) {
            // Body text follows Dynamic Type, starting from the iPhone's 17 pt.
            let fontSize = Int(UIFontMetrics(forTextStyle: .body).scaledValue(for: 17).rounded())
            EditorWebView(dir: dir, noteID: noteID, markdown: model.binding(noteID, \.text),
                          // tapTags: no ⌘ to click with; pages: "Add page" / "Link to a note…" on highlighted text, like the Mac
                          options: ["toolbar": true, "fontSize": fontSize, "titleLine": true, "datePattern": DateStyle.pattern,
                                    "tapTags": true, "pages": true],
                          openNote: openNote, openImage: { openedImage = $0 })
                .id("\(noteID)/\(dateFormat)")  // a fresh editor per note keeps undo history per note; new date format redraws
                // The web view makes room for the keyboard itself; SwiftUI shrinking it as well left iOS's find bar
                // scrolling its match out of sight.
                .ignoresSafeArea(.keyboard)
                .quickLookPreview($openedImage)
        } else {
            TextEditor(text: model.binding(noteID, \.text)).font(.body).padding(.horizontal)
        }
    }
}

private struct EditorWebView: UIViewRepresentable {
    let dir: URL
    let noteID: String
    @Binding var markdown: String
    let options: [String: Any]
    let openNote: (String) -> Void
    let openImage: (URL) -> Void

    /// iPhone-only styling on top of the shared page: side margins, no text inflation on rotation, one scrolling row
    /// of finger-sized toolbar buttons, a ✨ button and a block handle that are always visible (both are hover UI; the handle sits
    /// in the side margin beside the last tapped block, and a tap opens its menu), and no ✨ menu before iOS 26 (Apple Intelligence's on-device model needs it).
    private static var css: String {
        var css = """
            body { padding: 0 20px 48px; -webkit-text-size-adjust: 100%; }
            .mn-toolbar { flex-wrap: nowrap; overflow-x: auto; scrollbar-width: none;
                -webkit-mask-image: linear-gradient(to right, #000 calc(100% - 28px), transparent); }
            .mn-toolbar button { min-width: 36px; height: 36px; flex: none; }
            .mn-editor:has(.mn-ai) .mn-toolbar { padding-right: 0; margin-right: 44px; }
            .mn-ai > button { width: 36px; height: 36px; opacity: 1; }
            .mn-toolbar button[aria-label="Find in note"] { display: none; }
            .mn-content { padding-left: 0; } .mn-drag { margin-left: -20px; opacity: 0.6; pointer-events: auto; transition: none; } .mn-content .mn-date { white-space: nowrap; }
            """
        if #unavailable(iOS 26) { css += " .mn-ai { display: none; } .mn-editor:has(.mn-ai) .mn-toolbar { margin-right: 0; }" }
        return css
    }

    func makeCoordinator() -> Coordinator { Coordinator(self) }

    func makeUIView(context: Context) -> WKWebView {
        let config = WKWebViewConfiguration()
        config.userContentController.add(context.coordinator, name: "mn")
        config.setURLSchemeHandler(ImageScheme(), forURLScheme: NoteStore.imageScheme)
        let style = "document.head.append(Object.assign(document.createElement('style'), { textContent: \(Self.quoted(Self.css)) }))"
        config.userContentController.addUserScript(WKUserScript(source: style, injectionTime: .atDocumentEnd, forMainFrameOnly: true))
        config.writingToolsBehavior = .complete  // Apple Intelligence Writing Tools rewrite in place, like in Notes
        let web = WKWebView(frame: .zero, configuration: config)
        web.isOpaque = false
        web.backgroundColor = .clear
        web.scrollView.backgroundColor = .clear
        web.scrollView.keyboardDismissMode = .interactive
        web.isFindInteractionEnabled = true  // More ▸ Find in Note: iOS's find bar, like Safari's Find on Page
        web.navigationDelegate = context.coordinator
        web.uiDelegate = context.coordinator
        web.loadFileURL(dir.appendingPathComponent("editor.html"), allowingReadAccessTo: dir)
        context.coordinator.web = web
        return web
    }

    func updateUIView(_ web: WKWebView, context: Context) {
        context.coordinator.parent = self
        context.coordinator.push(markdown)  // e.g. the same note arrived from the Mac by sync
        if NotesModel.shared.findRequest == noteID {
            DispatchQueue.main.async { NotesModel.shared.findRequest = nil }  // not during a view update
            web.findInteraction?.presentFindNavigator(showingReplace: false)
        }
    }

    static func dismantleUIView(_ web: WKWebView, coordinator: Coordinator) {
        web.configuration.userContentController.removeScriptMessageHandler(forName: "mn")
    }

    static func quoted(_ value: Any) -> String {
        (try? JSONSerialization.data(withJSONObject: value, options: .fragmentsAllowed)).flatMap { String(data: $0, encoding: .utf8) } ?? "null"
    }

    final class Coordinator: NSObject, WKScriptMessageHandler, WKNavigationDelegate, WKUIDelegate {
        var parent: EditorWebView
        weak var web: WKWebView?
        private var ready = false
        private var shown: String?  // the Markdown the editor currently holds

        init(_ parent: EditorWebView) { self.parent = parent }

        private func call(_ function: String, _ args: Any...) {
            web?.evaluateJavaScript("MNHost.\(function)(...\(EditorWebView.quoted(args)))")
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
                if parent.markdown.isEmpty { call("focus") }  // a new note: the cursor is ready (the keyboard waits for a tap)
                // The shared ✨ menu says "on this Mac".
                let footer = "Apple Intelligence · on this \(UIDevice.current.model)"
                web?.evaluateJavaScript("document.querySelectorAll('.mn-ai-footer').forEach(e => e.textContent = \(EditorWebView.quoted(footer)))")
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
                        call("aiDone", id, try await Assistant.run(action, on: text), NSNull())
                    } catch {
                        call("aiDone", id, NSNull(), error.localizedDescription)
                    }
                }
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
            case "addPage":
                guard let id = body["id"] as? Int, let text = body["text"] as? String else { return }
                call("reply", id, NotesModel.shared.addPage(titled: text, from: parent.noteID), NSNull())
            case "findNotes":  // the Mac's: titles and first lines with the words, newest first
                guard let id = body["id"] as? Int else { return }
                let query = (body["query"] as? String ?? "").trimmingCharacters(in: .whitespaces)
                let found = NotesModel.shared.notes
                    .filter { $0.id != parent.noteID && !$0.locked }
                    .filter { query.isEmpty || $0.title.localizedCaseInsensitiveContains(query) || $0.preview.localizedCaseInsensitiveContains(query) }
                    .sorted { $0.updatedAt > $1.updatedAt }
                    .prefix(8)
                call("reply", id, found.map { ["id": $0.id, "title": $0.title, "preview": $0.preview] }, NSNull())
            case "findTags":  // the Mac's: every tag in use, most used first, then A to Z
                guard let id = body["id"] as? Int else { return }
                let counts = NotesModel.shared.notes.flatMap(\.tags).reduce(into: [String: Int]()) { $0[$1, default: 0] += 1 }
                call("reply", id, counts.sorted { ($1.value, $0.key) < ($0.value, $1.key) }.map { ["tag": $0.key, "count": $0.value] as [String: Any] }, NSNull())
            case "notePreview":
                // Lowercased here and in openNote: note:// links written before D76 hold uppercase ids.
                guard let id = body["id"] as? Int, let noteID = (body["note"] as? String)?.lowercased() else { return }
                guard let note = NotesModel.shared.note(noteID) else { return call("reply", id, NSNull(), "This note was deleted.") }
                call("reply", id, ["title": note.title, "preview": note.locked ? "Unlock it to read it." : String(note.preview.prefix(320))], NSNull())
            case "date":  // ⌘-click, so only with a hardware keyboard on the phone
                if let day = body["day"] as? String { NotesModel.shared.calendarRequest = day }
            case "tag":
                if let tag = body["tag"] as? String { NotesModel.shared.searchRequest = "#" + tag }
            case "openNote":
                if let id = body["id"] as? String { parent.openNote(id.lowercased()) }
            case "openImage":  // a tap on a picture (D89): the note's own in Quick Look, a web one in Safari
                guard let src = body["src"] as? String else { return }
                if let file = NoteStore.imageFile(src) { parent.openImage(file) }
                else if let url = URL(string: src), ["http", "https"].contains(url.scheme) { UIApplication.shared.open(url) }
            default:
                break
            }
        }

        // Links open in Safari (or their app), never inside the editor.
        func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction,
                     decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
            if action.navigationType == .linkActivated, let url = action.request.url {
                UIApplication.shared.open(url)
                return decisionHandler(.cancel)
            }
            decisionHandler(.allow)
        }

        // The editor opens web links with window.open; WebKit drops that without a UI delegate.
        func webView(_ webView: WKWebView, createWebViewWith configuration: WKWebViewConfiguration,
                     for action: WKNavigationAction, windowFeatures: WKWindowFeatures) -> WKWebView? {
            if let url = action.request.url { UIApplication.shared.open(url) }
            return nil
        }
    }
}
