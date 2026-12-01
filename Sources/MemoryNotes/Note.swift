import Foundation
import SQLite3
import UniformTypeIdentifiers
import notify

struct Note: Codable, Identifiable, Hashable {
    enum Kind: String, Codable { case app, url }

    var id = UUID().uuidString.lowercased()  // as the sync server's uuid columns return ids (D76)
    var kind: Kind
    var target: String  // bundle id for apps, "host/path" for websites
    var label: String
    var text = ""
    var createdAt = Date().timeIntervalSince1970 * 1000
    var updatedAt = Date().timeIntervalSince1970 * 1000
    var pinned = false
    /// Starred notes stay where they are in the list; the "Starred" filter shows only them (pinned ones go on top).
    var starred = false
    var folderID: String?
    var color: NoteColor?
    /// The text is an encrypted envelope (see NoteLock); title, preview, tags and dates stay hidden.
    var locked = false
}

/// Colour labels, the same set as Chrome's tab groups.
enum NoteColor: String, Codable, CaseIterable {
    case grey, blue, red, yellow, green, pink, purple, cyan, orange
}

extension Note {
    // The browser sends notes without the newer fields, so they decode as optional with defaults.
    private enum CodingKeys: String, CodingKey {
        case id, kind, target, label, text, createdAt, updatedAt, pinned, starred, folderID, color, locked
    }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        // Lowercased: a browser panel opened before D76 may send an uppercase id, which would save as a second note.
        self.init(id: try c.decode(String.self, forKey: .id).lowercased(), kind: try c.decode(Kind.self, forKey: .kind),
                  target: try c.decode(String.self, forKey: .target), label: try c.decode(String.self, forKey: .label),
                  text: try c.decodeIfPresent(String.self, forKey: .text) ?? "",
                  createdAt: try c.decode(Double.self, forKey: .createdAt), updatedAt: try c.decode(Double.self, forKey: .updatedAt),
                  pinned: try c.decodeIfPresent(Bool.self, forKey: .pinned) ?? false,
                  starred: try c.decodeIfPresent(Bool.self, forKey: .starred) ?? false,
                  folderID: try c.decodeIfPresent(String.self, forKey: .folderID)?.lowercased(),
                  color: try c.decodeIfPresent(NoteColor.self, forKey: .color),
                  locked: try c.decodeIfPresent(Bool.self, forKey: .locked) ?? false)
    }
}

/// A folder, like Apple Notes'. Deleting one is a tombstone (for sync); its notes go back to All Notes.
struct Folder: Identifiable, Hashable {
    var id = UUID().uuidString.lowercased()  // as Note.id (D76)
    var name: String
    var updatedAt = Date().timeIntervalSince1970 * 1000
}

extension Note {
    /// The first line without Markdown, like the title Apple Notes shows in its list.
    var title: String { locked ? "Locked Note" : plainLines(1).first ?? "New Note" }
    /// What follows the title, flattened to one line.
    var preview: String { locked ? "" : plainLines(5).dropFirst().joined(separator: " ") }
    var edited: Date { Date(timeIntervalSince1970: updatedAt / 1000) }
    /// A note can stand alone: no app or website, stored as a website note without an address.
    var hasSource: Bool { !target.isEmpty }

    var tags: [String] { locked ? [] : Self.tags(in: text) }

    /// Obsidian-style #tags, lowercased and in order of first use: "#ML", "#project/notes". A tag needs a letter
    /// ("#2024" isn't one) and doesn't count inside code or a link's address; "# Heading" has a space, so it's no tag.
    static func tags(in text: String) -> [String] {
        var inFence = false, seen = Set<String>(), found: [String] = []
        for line in text.split(separator: "\n", omittingEmptySubsequences: false) {
            if line.hasPrefix("```") { inFence.toggle(); continue }
            if inFence || !line.contains("#") { continue }  // Swift Regex is slow; most lines have no tag
            let prose = line.replacing(#/`[^`]*`|\]\([^)]*\)|<[^>]*>/#, with: " ")  // code spans, link targets, autolinks
            for match in prose.matches(of: #/(?:^|[\s(\[{,;:!?])#([\w\-/]*[^\W\d][\w\-/]*)/#) {
                let tag = String(match.1).lowercased().trimmingCharacters(in: CharacterSet(charactersIn: "/"))
                if !tag.isEmpty, seen.insert(tag).inserted { found.append(tag) }
            }
        }
        return found
    }

    // MARK: Tag chips and related notes (D77). Tags stay "#tag" text, so they sync and show everywhere as before.

    /// What "+ Tag" makes of what you type: "Project X" or "#Project/X" → "project-x", "project/x". Nil if it can't be
    /// a tag (it needs a letter).
    static func tagName(_ typed: String) -> String? {
        let name = typed.trimmingCharacters(in: .whitespaces).drop { $0 == "#" }
            .split(whereSeparator: \.isWhitespace).joined(separator: "-").lowercased()
        return tags(in: "#" + name) == [name] ? name : nil
    }

    /// The text with `#tag` added where it disturbs nothing: after a last line of only tags, else on a new last line,
    /// so the title and the writing stay as they were. Unchanged if the note has the tag already.
    static func adding(tag: String, to text: String) -> String {
        guard !tags(in: text).contains(tag) else { return text }
        var lines = text.components(separatedBy: "\n")
        if let last = lines.lastIndex(where: { !$0.trimmingCharacters(in: .whitespaces).isEmpty }), isTagLine(lines[last]) {
            lines[last] += " #" + tag
            return lines.joined(separator: "\n")
        }
        if text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty { return "#" + tag }
        return text + (text.hasSuffix("\n") ? "\n" : "\n\n") + "#" + tag
    }

    /// The text without `#tag`. A line of only tags loses it, and goes (with the blank line above it) once empty; in
    /// writing only the "#" goes, so the sentence still reads. Code and link addresses are left alone, as in `tags`.
    static func removing(tag: String, from text: String) -> String {
        var inFence = false, kept: [String] = []
        for line in text.components(separatedBy: "\n") {
            let fence = line.hasPrefix("```")
            if fence { inFence.toggle() }
            if fence || inFence || !line.contains("#") { kept.append(line); continue }
            if isTagLine(line) {
                let rest = line.split(whereSeparator: \.isWhitespace).filter { tags(in: String($0)) != [tag] }
                if !rest.isEmpty { kept.append(rest.joined(separator: " ")) }
                else if kept.last?.trimmingCharacters(in: .whitespaces).isEmpty == true { kept.removeLast() }
                continue
            }
            kept.append(line.replacing(#/(`[^`]*`|\]\([^)]*\)|<[^>]*>)|(^|[\s(\[{,;:!?])#([\w\-/]*[^\W\d][\w\-/]*)/#) { m in
                guard m.output.1 == nil, let before = m.output.2, let name = m.output.3,
                      name.lowercased().trimmingCharacters(in: CharacterSet(charactersIn: "/")) == tag else { return m.output.0 }
                return before + name
            })
        }
        return kept.joined(separator: "\n")
    }

    /// "#noteanywhere #bug": a line of only tags, where "+ Tag" adds them.
    private static func isTagLine(_ line: String) -> Bool {
        let words = line.split(whereSeparator: \.isWhitespace)
        return !words.isEmpty && words.allSatisfy { $0.hasPrefix("#") && tags(in: String($0)).count == 1 }
    }

    /// Other notes with any of this note's tags: most tags in common first, then the most recently edited.
    /// shortcut: parses every note's tags per call, fine for thousands of notes; keep a tag index if libraries outgrow it.
    static func related(to note: Note, in notes: [Note], limit: Int = 8) -> [(note: Note, shared: [String])] {
        let mine = Set(note.tags)
        guard !mine.isEmpty else { return [] }
        let matches = notes.compactMap { other -> (note: Note, shared: [String])? in
            guard other.id != note.id else { return nil }
            let shared = other.tags.filter(mine.contains)
            return shared.isEmpty ? nil : (other, shared)
        }
        return Array(matches.sorted { ($0.shared.count, $0.note.updatedAt) > ($1.shared.count, $1.note.updatedAt) }.prefix(limit))
    }

    /// Lines with a date: "@2026-10-30" (what the editor writes) or Obsidian Tasks' "📅 2026-10-30". A checklist
    /// line is a task, shown done when checked. The calendar puts each on its day.
    var dates: [DatedLine] {
        guard !locked else { return [] }
        var inFence = false, found: [DatedLine] = []
        for (index, line) in text.split(separator: "\n", omittingEmptySubsequences: false).enumerated() {
            if line.hasPrefix("```") { inFence.toggle(); continue }
            if inFence || !(line.contains("@") || line.contains("📅")) { continue }  // most lines have no date
            let prose = line.replacing(#/`[^`]*`/#, with: " ")
            // "@2026-12-03 - @2026-12-06" (or –, —, "to") is every day from the first to the last. "{red}" right after a
            // date is that event's own colour (D67), on either end of a range.
            let range = #/(?:@|📅\s?)(\d{4}-\d{2}-\d{2})(?:\{([a-z]+)\})?\s*(?:-|–|—|to)\s*(?:@|📅\s?)(\d{4}-\d{2}-\d{2})(?:\{([a-z]+)\})?(?![\w-])/#
            let spans = prose.matches(of: range)
                .map { (String($0.1), String($0.3), NoteColor(rawValue: String($0.2 ?? $0.4 ?? ""))) }
                .filter { DatedLine.isDay($0.0) && DatedLine.isDay($0.1) && $0.0 != $0.1 }.map { (min($0.0, $0.1), max($0.0, $0.1), $0.2) }
            let rest = spans.isEmpty ? prose : prose.replacing(range, with: " ")
            var days: [String: NoteColor?] = [:]  // a date twice on a line is one event; the first colour given wins
            for m in rest.matches(of: #/(?:^|[\s(\[])(?:@|📅\s?)(\d{4}-\d{2}-\d{2})(?:\{([a-z]+)\})?(?![\w-])/#)
            where DatedLine.isDay(String(m.1)) {
                let color = m.2.flatMap { NoteColor(rawValue: String($0)) }
                if days[String(m.1)] == nil || days[String(m.1)]! == nil { days[String(m.1)] = color }
            }
            guard !days.isEmpty || !spans.isEmpty else { continue }
            let task = line.firstMatch(of: #/^\s*[-*+]\s+\[([ xX])\]\s/#)
            let words = Note.plain(Substring(rest.replacing(#/(?:@|📅\s?)\d{4}-\d{2}-\d{2}(?:\{[a-z]+\})?/#, with: "")))
                .replacing(#/\s{2,}/#, with: " ")
            let dated = { (day: String, span: (String, String)?, color: NoteColor?) in
                DatedLine(noteID: id, line: index, day: day, text: words.isEmpty ? title : words, isTask: task != nil,
                          done: task.map { $0.1 != " " } ?? false, first: span?.0, last: span?.1, color: color)
            }
            for (day, color) in days.sorted(by: { $0.key < $1.key }) { found.append(dated(day, nil, color)) }
            for span in spans { found += DatedLine.days(from: span.0, to: span.1).map { dated($0, (span.0, span.1), span.2) } }
        }
        return found
    }

    /// True for "#project" on a note tagged #project or #project/notes, like Obsidian's tag search.
    func hasTag(_ tag: String) -> Bool { tags.contains { $0 == tag || $0.hasPrefix(tag + "/") } }

    /// The first `limit` non-empty lines as plain text; the sidebar asks for every note's title and preview.
    private func plainLines(_ limit: Int) -> [String] {
        var inFence = false, found: [String] = []
        for line in text.split(separator: "\n") {
            if found.count == limit { break }
            if line.hasPrefix("```") { inFence.toggle(); continue }
            if !inFence, line.hasPrefix("↖ ["), line.contains("](note://") { continue }  // a page's way back, not its content
            let plain = inFence ? String(line).trimmingCharacters(in: .whitespaces) : Self.plain(line)
            if !plain.isEmpty { found.append(plain) }
        }
        return found
    }

    /// One line of Markdown as plain text: no heading/list/quote/checkbox markers, emphasis, code ticks or link targets.
    static func plain(_ line: Substring) -> String {
        // Every pattern below needs one of these, or a list number; plain prose skips the (slow) regexes.
        guard line.contains(where: { "#>-*+_~`[|@📅".contains($0) }) || line.drop(while: \.isWhitespace).first?.isNumber == true
        else { return line.trimmingCharacters(in: .whitespaces) }
        // A link card is a callout, "> [!bookmark] [Title](url)"; the marker isn't text.
        return line.replacing(#/^\s*(#{1,6}\s+|>\s*(?:\[!bookmark\]\s*)?|[-*+]\s+\[[ xX]\]\s+|[-*+]\s+|\d+[.)]\s+)*/#, with: "")
            .replacing(#/^\s*(-{3,}|\*{3,}|_{3,}|\|?[\s:|-]+\|[\s:|-]*)\s*$/#, with: "")  // rules, table separators
            .replacing(#/!?\[([^\]]*)\]\([^)]*\)/#) { $0.1 }
            .replacing(#/\*\*|__|~~|`/#, with: "")
            .replacing(#/\*(\S|\S[^*]*\S)\*/#) { $0.1 }  // *italic*, but not "2 * 3"
            .replacing(#/\s*\|\s*/#, with: "  ")
            .replacing(#/(?:@|📅\s?)(\d{4}-\d{2}-\d{2})(?:\{[a-z]+\})?(?![\w-])/#) { DatedLine.isDay(String($0.1)) ? DateStyle.format(String($0.1)) : String($0.0) }
            .trimmingCharacters(in: .whitespaces)
    }
}

extension Note {
    /// A website note's target for a page, the way the browser extension makes it: "github.com/vercel/next.js",
    /// without scheme, "www.", query, hash or trailing "/". Empty for addresses that aren't web pages.
    /// Where the query names the page it keeps that one part: "youtube.com/watch?v=9GHCiiDLHQ4" (D70).
    static func pageTarget(_ url: URL) -> String {
        guard ["http", "https"].contains(url.scheme?.lowercased()),
              let parts = URLComponents(url: url, resolvingAgainstBaseURL: false),
              let host = parts.percentEncodedHost, !host.isEmpty else { return "" }
        var path = parts.percentEncodedPath  // still encoded, like location.pathname
        if path.hasSuffix("/") { path.removeLast() }
        let site = host.lowercased().replacing(#/^www\./#, with: "")
        return site + (parts.port.map { ":\($0)" } ?? "") + path + pageQuery(site, path, parts.percentEncodedQueryItems ?? [])
    }

    /// "?v=9GHCiiDLHQ4" on the sites whose address names the page after "?": a YouTube video or search, a Google search.
    /// Encoded like the extension's encodeURIComponent; mirrors queryName in extension/content.js.
    private static func pageQuery(_ host: String, _ path: String, _ items: [URLQueryItem]) -> String {
        let name: String? = switch (host, path) {
        case ("youtube.com", "/watch"): "v"
        case ("youtube.com", "/results"): "search_query"
        case (_, "/search") where host.hasPrefix("google."): "q"
        default: nil
        }
        guard let name, let raw = items.first(where: { $0.name == name })?.value,
              let value = raw.replacingOccurrences(of: "+", with: " ").removingPercentEncoding, !value.isEmpty,
              let encoded = value.addingPercentEncoding(withAllowedCharacters: uriComponent) else { return "" }
        return "?\(name)=\(encoded)"
    }

    private static let uriComponent = CharacterSet(charactersIn: "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_.!~*'()")
}

/// One dated line of a note: a task due that day, or anything else written for it.
struct DatedLine: Hashable, Identifiable {
    let noteID: String
    let line: Int  // index in the note's text, so the calendar can tick the task
    let day: String  // "yyyy-MM-dd"
    let text: String
    let isTask: Bool
    let done: Bool
    /// A range's first and last day ("@2026-12-03 - @2026-12-06"), on each of its days; nil for a single day.
    var first: String? = nil
    var last: String? = nil
    /// Its own colour, "{red}" after its date; over the note's colour label.
    var color: NoteColor? = nil
    var id: String { "\(noteID)/\(line)/\(day)/\(first ?? "")" }

    /// `line` with this event's colour set or removed: "{red}" goes after its date as written first (either end of a
    /// range), and any other colour on its dates comes off, since the first one is what's read.
    func recolor(_ line: String, _ color: NoteColor?) -> String {
        let days = [first, last].compactMap { $0 }
        let token = try! Regex("((?:@|📅\\s?)(?:\((days.isEmpty ? [day] : days).joined(separator: "|"))))(?:\\{[a-z]+\\})?(?![\\w-])")
        var colored = false
        return line.replacing(token) { m in
            defer { colored = true }
            return String(line[m.output[1].range!]) + (colored ? "" : color.map { "{\($0.rawValue)}" } ?? "")
        }
    }
    var isRange: Bool { first != nil }

    /// Every day from `first` to `last`, both included.
    /// shortcut: stops after a year, so a typo like 2026→2062 can't fill decades; lift it if anyone plans longer.
    static func days(from first: String, to last: String) -> [String] {
        guard var day = parser.date(from: first) else { return [] }
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = parser.timeZone
        var out: [String] = []
        while out.count < 366, case let key = parser.string(from: day), key <= last {
            out.append(key)
            day = calendar.date(byAdding: .day, value: 1, to: day)!
        }
        return out
    }

    /// Dated lines by day. Ranges come first, earliest start first, so one keeps its row across its days.
    static func byDay(_ lines: [DatedLine]) -> [String: [DatedLine]] {
        Dictionary(grouping: lines, by: \.day).mapValues { day in
            day.filter(\.isRange).sorted { ($0.first!, $1.last!, $0.noteID, $0.line) < ($1.first!, $0.last!, $1.noteID, $1.line) }
                + day.filter { !$0.isRange }
        }
    }

    private static let parser: DateFormatter = {
        let f = DateFormatter()
        f.locale = Locale(identifier: "en_US_POSIX")
        f.dateFormat = "yyyy-MM-dd"
        f.isLenient = false
        return f
    }()

    /// "2026-02-30" looks like a date but isn't one.
    static func isDay(_ day: String) -> Bool { parser.date(from: day).map { parser.string(from: $0) == day } ?? false }
}

/// How dates in notes read. Notes keep "@2026-10-30" (the calendar, sync and Obsidian rely on it); the editor's chips
/// and the note previews show it in the pattern chosen in Settings, or the region's (30/10/2026 for en_IN).
enum DateStyle {
    static let key = "dateFormat"  // "" = Automatic
    static let numeric = ["", "dd/MM/yyyy", "MM/dd/yyyy", "yyyy-MM-dd"]
    /// With the day and month by name; a pattern without a year shows it only for other years.
    static let named = ["EEEE, d MMMM", "d MMMM yyyy", "EEE, d MMM yyyy"]
    static var choices: [String] { numeric + named }

    static var pattern: String {
        let chosen = UserDefaults.standard.string(forKey: key) ?? ""
        return chosen.isEmpty ? region : chosen
    }

    /// The region's numeric date with a 4-digit year: "dd/MM/yyyy" (India, UK), "MM/dd/yyyy" (US), "dd.MM.yyyy" (Germany).
    static var region: String { DateFormatter.dateFormat(fromTemplate: "ddMMyyyy", options: 0, locale: .current) ?? "yyyy-MM-dd" }

    /// "2026-10-30" in `pattern`; the same rule as the editor's formatDay. Names are English, like the app.
    static func format(_ day: String, _ pattern: String = pattern,
                       thisYear: Int = Calendar.current.component(.year, from: .now)) -> String {
        let parts = day.split(separator: "-").map(String.init)
        guard parts.count == 3, let y = Int(parts[0]), let m = Int(parts[1]), let d = Int(parts[2]), (1...12).contains(m) else { return day }
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = .gmt
        let weekday = calendar.date(from: DateComponents(year: y, month: m, day: d)).map { calendar.component(.weekday, from: $0) } ?? 1
        let out = pattern.replacing(#/E+|d+|M+|y+/#) { match in
            let token = match.output
            switch token.first {
            case "E": return token.count > 3 ? names.weekdaySymbols[weekday - 1] : names.shortWeekdaySymbols[weekday - 1]
            case "d": return token.count > 1 ? parts[2] : String(d)
            case "M": return token.count > 3 ? names.monthSymbols[m - 1] : token.count == 3 ? names.shortMonthSymbols[m - 1]
                : token.count == 2 ? parts[1] : String(m)
            default: return parts[0]
            }
        }
        return pattern.contains("y") || y == thisYear ? out : "\(out) \(y)"
    }

    private static let names: DateFormatter = {
        let names = DateFormatter()
        names.locale = Locale(identifier: "en_US_POSIX")
        return names
    }()
}

/// Apple Intelligence's title and tags for one version of a note.
struct Suggestion: Hashable {
    let noteID: String
    let updatedAt: Double
    let title: String
    let tags: [String]
}

/// A note as it was at the end of one local day (its last save that day).
struct Snapshot: Identifiable, Hashable {
    let day: String  // "yyyy-MM-dd", local time
    let note: Note
    var id: String { note.id + "/" + day }
}

/// One SQLite database shared by the app and the short-lived browser host process (WAL lets both write).
/// Deletes are soft (deleted_at) so a future sync can propagate them; every read skips deleted notes.
enum NoteStore {
    struct BadID: Error {}
    struct SQLError: Error, CustomStringConvertible { let description: String }

    /// Posted (Darwin notify, crosses processes) after every committed note change.
    static let changed = "com.memorynotes.changed"
    static let embeddingModel = "sentence-transformers/all-MiniLM-L6-v2"

    static let appGroup = "group.com.memorynotes"
    static let root: URL = {
        #if os(iOS)
        // Shared with the Share and Safari extensions.
        let shared = FileManager.default.containerURL(forSecurityApplicationGroupIdentifier: appGroup)
        #else
        let shared: URL? = nil
        #endif
        let root = ProcessInfo.processInfo.environment["MEMORYNOTES_DIR"].map { URL(fileURLWithPath: $0) }
            ?? shared?.appendingPathComponent("MemoryNotes")
            ?? FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask)[0]
                .appendingPathComponent("MemoryNotes")
        try? FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
        return root
    }()

    // MARK: Notes

    static func loadAll() -> [Note] {
        (try? query("""
            SELECT id, kind, target, title, body_md, created_at, updated_at, pinned, folder_id, color, locked, starred FROM notes
            WHERE deleted_at IS NULL ORDER BY created_at
            """, [], note)) ?? []
    }

    /// Website notes for a page and every page under it, never its parents.
    /// "github.com/" shows the whole site; "github.com/vercel" shows github.com/vercel/next.js but not github.com.
    static func notes(under url: String) -> [Note] {
        var page = url
        while page.hasSuffix("/") { page.removeLast() }
        // "0" sorts right after "/", so [page/, page0) is exactly the targets under this page, on the (kind, target) index.
        return (try? query("""
            SELECT id, kind, target, title, body_md, created_at, updated_at, pinned, folder_id, color, locked, starred FROM notes
            WHERE deleted_at IS NULL AND locked = 0 AND kind = 'url' AND (target = ?1 OR (target >= ?2 AND target < ?3))
            ORDER BY created_at
            """, [page, page + "/", page + "0"], note)) ?? []
    }

    static func loadHistory() -> [Snapshot] {
        (try? query("""
            SELECT n.id, n.kind, n.target, n.title, s.body_md, n.created_at, s.updated_at,
                n.pinned, n.folder_id, n.color, n.locked, n.starred, s.day
            FROM snapshots s JOIN notes n ON n.id = s.note_id
            WHERE n.deleted_at IS NULL ORDER BY s.updated_at
            """, []) { Snapshot(day: text($0, 12), note: note($0)) }) ?? []
    }

    /// Upserts the note and that day's snapshot together. Saving a deleted note, or one whose kind differs
    /// (e.g. the browser reusing an app note's id), changes nothing.
    static func save(_ note: Note) throws {
        try validate(note.id)
        try transaction {
            try run("""
                INSERT INTO notes (id, kind, target, title, body_md, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)
                ON CONFLICT (id) DO UPDATE SET target = excluded.target, title = excluded.title,
                    body_md = excluded.body_md, updated_at = excluded.updated_at, dirty = 1
                WHERE notes.deleted_at IS NULL AND notes.kind = excluded.kind
                    AND (notes.locked = 0 OR excluded.body_md LIKE 'mnlock:v1:%')  -- a stale tab can't unlock it
                """, [note.id, note.kind.rawValue, note.target, note.label, note.text, note.createdAt, note.updatedAt])
            guard sqlite3_changes(try db()) > 0 else { return }
            try run("""
                INSERT INTO snapshots (note_id, day, body_md, updated_at) VALUES (?, ?, ?, ?)
                ON CONFLICT (note_id, day) DO UPDATE SET body_md = excluded.body_md, updated_at = excluded.updated_at, dirty = 1
                """, [note.id, day(note.updatedAt), note.text, note.updatedAt])
        }
        notify_post(changed)
    }

    static func delete(_ id: String) throws {
        try validate(id)
        let now = Date().timeIntervalSince1970 * 1000
        try transaction { try run("UPDATE notes SET deleted_at = ?, updated_at = ?, dirty = 1 WHERE id = ? AND deleted_at IS NULL", [now, now, id]) }
        notify_post(changed)
    }

    // MARK: Images (D53): bytes in images/<id>, shown in notes as ![](noteimage:<id>)

    struct ImageError: LocalizedError { let errorDescription: String? }

    /// What browsers and WebKit both draw; HEIC only in WebKit (Mac, iPhone).
    static let imageTypes: Set = ["image/png", "image/jpeg", "image/gif", "image/webp", "image/avif", "image/heic", "image/heif"]
    static let maxImageBytes = 20 << 20
    static let imageScheme = "noteimage"  // served by ImageScheme in the apps' web views
    static var imagesDir: URL { root.appendingPathComponent("images") }

    /// Keeps a pasted or dropped image and returns its id. The note that shows it saves separately, and that save
    /// is what tells sync to push both.
    // shortcut: images are never deleted (like a deleted note's text); clean up unreferenced ones with "wipe on delete".
    static func saveImage(_ data: Data, type: String) throws -> String {
        guard imageTypes.contains(type) else { throw ImageError(errorDescription: "Notes can't hold this kind of image (\(type)).") }
        guard data.count <= maxImageBytes else { throw ImageError(errorDescription: "Images can be up to \(maxImageBytes >> 20) MB.") }
        let id = UUID().uuidString.lowercased()
        try FileManager.default.createDirectory(at: imagesDir, withIntermediateDirectories: true)
        try data.write(to: imagesDir.appendingPathComponent(id), options: .atomic)
        try transaction { try run("INSERT INTO images (id, type, created_at) VALUES (?, ?, ?)", [id, type, Date().timeIntervalSince1970 * 1000]) }
        return id
    }

    /// A note's image as a file named by its type, for Quick Look (D89), which goes by the name: a copy in the
    /// temporary folder. nil for a source that isn't noteimage:<id>, or an image this device doesn't have.
    static func imageFile(_ src: String) -> URL? {
        guard src.hasPrefix(imageScheme + ":"), case let id = String(src.dropFirst(imageScheme.count + 1)), let image = image(id),
              let ext = UTType(mimeType: image.type)?.preferredFilenameExtension else { return nil }
        let file = FileManager.default.temporaryDirectory.appendingPathComponent("Images/\(id)/Image.\(ext)")
        try? FileManager.default.createDirectory(at: file.deletingLastPathComponent(), withIntermediateDirectories: true)
        return (try? image.data.write(to: file, options: .atomic)) == nil ? nil : file
    }

    /// nil when the id is unknown, or its bytes haven't arrived from another device yet.
    static func image(_ id: String) -> (data: Data, type: String)? {
        guard (try? validate(id)) != nil, let type = (try? query("SELECT type FROM images WHERE id = ?", [id]) { text($0, 0) })?.first,
              let data = try? Data(contentsOf: imagesDir.appendingPathComponent(id)) else { return nil }
        return (data, type)
    }

    // MARK: Locked notes

    /// Locks or unlocks a note. Locking also replaces its history with the envelope and drops its search vector,
    /// so no readable copy is left in the database (or, through sync, in the cloud).
    static func setLocked(_ id: String, text: String, locked: Bool) throws {
        try validate(id)
        let now = Date().timeIntervalSince1970 * 1000
        try transaction {
            try run("UPDATE notes SET body_md = ?, locked = ?, updated_at = ?, dirty = 1 WHERE id = ? AND deleted_at IS NULL",
                    [text, locked ? 1 : 0, now, id])
            try run("UPDATE snapshots SET body_md = ?, updated_at = ?, dirty = 1 WHERE note_id = ?", [text, now, id])
            try run("DELETE FROM embeddings WHERE note_id = ?", [id])
        }
        notify_post(changed)
    }

    // MARK: Pins, colours, folders

    /// Pin, colour or folder changes. They add a millisecond to updated_at rather than taking "now": enough for
    /// sync's newer-wins rule to carry them, without moving the note to "Today" in the list.
    static func saveMeta(_ note: Note) throws {
        try validate(note.id)
        let folder: Any = note.folderID ?? NSNull(), color: Any = note.color?.rawValue ?? NSNull()
        try transaction {
            try run("""
                UPDATE notes SET pinned = ?, starred = ?, folder_id = (SELECT id FROM folders WHERE id = ? AND deleted_at IS NULL),
                    color = ?, updated_at = updated_at + 1, dirty = 1
                WHERE id = ? AND deleted_at IS NULL
                """, [note.pinned ? 1 : 0, note.starred ? 1 : 0, folder, color, note.id])
        }
        notify_post(changed)
    }

    static func folders() -> [Folder] {
        (try? query("SELECT id, name, updated_at FROM folders WHERE deleted_at IS NULL ORDER BY name COLLATE NOCASE", []) {
            Folder(id: text($0, 0), name: text($0, 1), updatedAt: sqlite3_column_double($0, 2))
        }) ?? []
    }

    static func saveFolder(_ folder: Folder) throws {
        try validate(folder.id)
        try transaction {
            try run("""
                INSERT INTO folders (id, name, updated_at, dirty) VALUES (?, ?, ?, 1)
                ON CONFLICT (id) DO UPDATE SET name = excluded.name, updated_at = excluded.updated_at, dirty = 1
                """, [folder.id, folder.name, Date().timeIntervalSince1970 * 1000])
        }
        notify_post(changed)
    }

    /// A tombstone; its notes return to All Notes (they aren't deleted with it).
    static func deleteFolder(_ id: String) throws {
        try validate(id)
        let now = Date().timeIntervalSince1970 * 1000
        try transaction {
            try run("UPDATE folders SET deleted_at = ?, updated_at = ?, dirty = 1 WHERE id = ?", [now, now, id])
            try run("UPDATE notes SET folder_id = NULL, updated_at = updated_at + 1, dirty = 1 WHERE folder_id = ?", [id])
        }
        notify_post(changed)
    }

    // MARK: Cloud sync (rows as the server stores them; see CloudSync)

    struct CloudNote: Codable, Equatable {
        var id: String, kind: String, target: String, label: String, body_md: String
        var created_at: Double, updated_at: Double, deleted_at: Double?
        var pinned: Bool?, folder_id: String?, color: String?, locked: Bool?, starred: Bool?
        var seq: Int?
    }

    struct CloudFolder: Codable, Equatable {
        var id: String, name: String, updated_at: Double, deleted_at: Double?
        var seq: Int?
    }

    static func dirtyFolders() -> [CloudFolder] {
        (try? query("SELECT id, name, updated_at, deleted_at FROM folders WHERE dirty = 1", []) { row in
            CloudFolder(id: text(row, 0), name: text(row, 1), updated_at: sqlite3_column_double(row, 2),
                        deleted_at: sqlite3_column_type(row, 3) == SQLITE_NULL ? nil : sqlite3_column_double(row, 3))
        }) ?? []
    }

    struct CloudSnapshot: Codable, Equatable {
        var note_id: String, day: String, body_md: String, updated_at: Double
        var seq: Int?
    }

    static func dirtyNotes(limit: Int = 200) -> [CloudNote] {
        (try? query("""
            SELECT id, kind, target, title, body_md, created_at, updated_at, deleted_at, pinned, folder_id, color, locked, starred
            FROM notes WHERE dirty = 1 LIMIT ?
            """, [limit]) { row in
            CloudNote(id: text(row, 0), kind: text(row, 1), target: text(row, 2), label: text(row, 3), body_md: text(row, 4),
                      created_at: sqlite3_column_double(row, 5), updated_at: sqlite3_column_double(row, 6),
                      deleted_at: sqlite3_column_type(row, 7) == SQLITE_NULL ? nil : sqlite3_column_double(row, 7),
                      pinned: sqlite3_column_int(row, 8) != 0,
                      folder_id: sqlite3_column_type(row, 9) == SQLITE_NULL ? nil : text(row, 9),
                      color: sqlite3_column_type(row, 10) == SQLITE_NULL ? nil : text(row, 10),
                      locked: sqlite3_column_int(row, 11) != 0, starred: sqlite3_column_int(row, 12) != 0)
        }) ?? []
    }

    static func dirtySnapshots(limit: Int = 500) -> [CloudSnapshot] {
        (try? query("SELECT note_id, day, body_md, updated_at FROM snapshots WHERE dirty = 1 LIMIT ?", [limit]) { row in
            CloudSnapshot(note_id: text(row, 0), day: text(row, 1), body_md: text(row, 2), updated_at: sqlite3_column_double(row, 3))
        }) ?? []
    }

    /// An image row: the bytes travel separately, sealed, through Storage (CloudSync).
    struct CloudImage: Codable, Equatable {
        var id: String, type: String, created_at: Double
        var seq: Int?
    }

    static func dirtyImages(limit: Int = 50) -> [CloudImage] {
        (try? query("SELECT id, type, created_at FROM images WHERE dirty = 1 LIMIT ?", [limit]) { row in
            CloudImage(id: text(row, 0), type: text(row, 1), created_at: sqlite3_column_double(row, 2))
        }) ?? []
    }

    /// A pulled image row worth downloading: well-formed, and not complete on this device yet. Bad rows are skipped, like bad notes.
    static func wantsImage(_ image: CloudImage) -> Bool {
        guard (try? validate(image.id)) != nil, imageTypes.contains(image.type) else { return false }
        let hasRow = (try? query("SELECT 1 FROM images WHERE id = ?", [image.id]) { _ in true })?.isEmpty == false
        return !hasRow || !FileManager.default.fileExists(atPath: imagesDir.appendingPathComponent(image.id).path)
    }

    /// A pulled image's bytes: the file first, then the row, so a row never points at nothing.
    static func saveRemoteImage(_ image: CloudImage, data: Data) throws {
        try validate(image.id)
        guard imageTypes.contains(image.type), data.count <= maxImageBytes else {
            throw ImageError(errorDescription: "A synced image isn't one notes can hold (\(image.type), \(data.count) bytes).")
        }
        try FileManager.default.createDirectory(at: imagesDir, withIntermediateDirectories: true)
        try data.write(to: imagesDir.appendingPathComponent(image.id), options: .atomic)
        try transaction {
            try run("INSERT OR IGNORE INTO images (id, type, created_at, dirty) VALUES (?, ?, ?, 0)", [image.id, image.type, image.created_at])
        }
    }

    /// After a push: clean only rows nobody edited meanwhile. Images never change, so any pushed one is clean.
    static func markPushed(notes: [CloudNote] = [], snapshots: [CloudSnapshot] = [], folders: [CloudFolder] = [],
                           images: [CloudImage] = []) throws {
        try transaction {
            for i in images { try run("UPDATE images SET dirty = 0 WHERE id = ?", [i.id]) }
            for f in folders { try run("UPDATE folders SET dirty = 0 WHERE id = ? AND updated_at = ?", [f.id, f.updated_at]) }
            for n in notes { try run("UPDATE notes SET dirty = 0 WHERE id = ? AND updated_at = ?", [n.id, n.updated_at]) }
            for s in snapshots {
                try run("UPDATE snapshots SET dirty = 0 WHERE note_id = ? AND day = ? AND updated_at = ?", [s.note_id, s.day, s.updated_at])
            }
        }
    }

    /// Pulled rows: the newer edit wins and deletes stick, as on the server. Posts `changed` when anything changed.
    static func applyRemote(notes: [CloudNote], snapshots: [CloudSnapshot], folders: [CloudFolder] = []) throws {
        var changes: Int32 = 0
        try transaction {
            let handle = try db()
            let before = sqlite3_total_changes(handle)
            for f in folders where (try? validate(f.id)) != nil {  // before notes, which may point at them
                try run("""
                    INSERT INTO folders (id, name, updated_at, deleted_at, dirty) VALUES (?, ?, ?, ?, 0)
                    ON CONFLICT (id) DO UPDATE SET name = excluded.name, updated_at = excluded.updated_at,
                        deleted_at = coalesce(folders.deleted_at, excluded.deleted_at), dirty = 0
                    WHERE excluded.updated_at > folders.updated_at
                    """, [f.id, f.name, f.updated_at, f.deleted_at ?? NSNull()])
            }
            for n in notes where (try? validate(n.id)) != nil && (n.kind == "app" || n.kind == "url") {
                let deleted: Any = n.deleted_at ?? NSNull()
                try run("""
                    INSERT INTO notes (id, kind, target, title, body_md, created_at, updated_at, deleted_at,
                        pinned, folder_id, color, locked, starred, dirty)
                    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, (SELECT id FROM folders WHERE id = ?), ?, ?, ?, 0)
                    ON CONFLICT (id) DO UPDATE SET target = excluded.target, title = excluded.title, body_md = excluded.body_md,
                        updated_at = excluded.updated_at, deleted_at = coalesce(notes.deleted_at, excluded.deleted_at),
                        pinned = excluded.pinned, folder_id = excluded.folder_id, color = excluded.color,
                        locked = excluded.locked, starred = excluded.starred, dirty = 0
                    WHERE excluded.updated_at > notes.updated_at
                    """, [n.id, n.kind, n.target, n.label, n.body_md, n.created_at, n.updated_at, deleted,
                          (n.pinned ?? false) ? 1 : 0, n.folder_id ?? NSNull(), n.color ?? NSNull(), (n.locked ?? false) ? 1 : 0,
                          (n.starred ?? false) ? 1 : 0])
                if let at = n.deleted_at {  // deleted elsewhere, even if edited here later
                    try run("UPDATE notes SET deleted_at = ? WHERE id = ? AND deleted_at IS NULL", [at, n.id])
                }
            }
            for s in snapshots {
                try run("""
                    INSERT INTO snapshots (note_id, day, body_md, updated_at, dirty)
                    SELECT ?1, ?2, ?3, ?4, 0 WHERE EXISTS (SELECT 1 FROM notes WHERE id = ?1)
                    ON CONFLICT (note_id, day) DO UPDATE SET body_md = excluded.body_md, updated_at = excluded.updated_at, dirty = 0
                    WHERE excluded.updated_at > snapshots.updated_at
                    """, [s.note_id, s.day, s.body_md, s.updated_at])
            }
            changes = sqlite3_total_changes(handle) - before
        }
        if changes > 0 { notify_post(changed) }
    }

    static func syncValue(_ key: String) -> String? {
        (try? query("SELECT value FROM sync_state WHERE key = ?", [key]) { text($0, 0) })?.first
    }

    static func setSyncValue(_ key: String, _ value: String?) throws {
        try transaction {
            if let value { try run("INSERT OR REPLACE INTO sync_state (key, value) VALUES (?, ?)", [key, value]) }
            else { try run("DELETE FROM sync_state WHERE key = ?", [key]) }
        }
    }

    /// Signing in to a different account: everything here goes up to it, and its notes come down from the start.
    static func resetSync() throws {
        try transaction {
            try run("UPDATE notes SET dirty = 1", [])
            try run("UPDATE folders SET dirty = 1", [])
            try run("UPDATE snapshots SET dirty = 1", [])
            try run("UPDATE images SET dirty = 1", [])
            try run("DELETE FROM sync_state WHERE key LIKE 'cursor.%'", [])
        }
    }

    // MARK: Embeddings and icons (derived caches: no change notification)

    static func vectors() -> [String: (updatedAt: Double, vector: [Float])] {
        let rows = (try? query("""
            SELECT e.note_id, e.updated_at, e.vector FROM embeddings e JOIN notes n ON n.id = e.note_id
            WHERE n.deleted_at IS NULL AND e.model = ?
            """, [embeddingModel]) { row in
            (text(row, 0), sqlite3_column_double(row, 1), floats(blob(row, 2)))
        }) ?? []
        return Dictionary(rows.map { ($0.0, (updatedAt: $0.1, vector: $0.2)) }, uniquingKeysWith: { a, _ in a })
    }

    static func saveVector(_ id: String, updatedAt: Double, vector: [Float]) throws {
        let data = vector.withUnsafeBufferPointer { Data(buffer: $0) }  // Float32, little-endian on every Mac
        try transaction {
            try run("""
                INSERT INTO embeddings (note_id, model, updated_at, vector) VALUES (?, ?, ?, ?)
                ON CONFLICT (note_id) DO UPDATE SET model = excluded.model, updated_at = excluded.updated_at, vector = excluded.vector
                """, [id, embeddingModel, updatedAt, data])
        }
    }

    /// Suggested title and tags, keyed by note id, with the note version they were made from.
    static func suggestions() -> [String: Suggestion] {
        let rows = (try? query("""
            SELECT s.note_id, s.updated_at, s.title, s.tags_json FROM suggestions s JOIN notes n ON n.id = s.note_id
            WHERE n.deleted_at IS NULL
            """, []) { row in
            Suggestion(noteID: text(row, 0), updatedAt: sqlite3_column_double(row, 1), title: text(row, 2),
                       tags: (try? JSONDecoder().decode([String].self, from: Data(text(row, 3).utf8))) ?? [])
        }) ?? []
        return Dictionary(rows.map { ($0.noteID, $0) }, uniquingKeysWith: { a, _ in a })
    }

    static func saveSuggestion(_ s: Suggestion) throws {
        let tags = String(data: try JSONEncoder().encode(s.tags), encoding: .utf8) ?? "[]"
        try transaction {
            try run("INSERT OR REPLACE INTO suggestions (note_id, updated_at, title, tags_json) VALUES (?, ?, ?, ?)",
                    [s.noteID, s.updatedAt, s.title, tags])
        }
    }

    static func icon(_ key: String) -> Data? {
        (try? query("SELECT png FROM icons WHERE key = ?", [key]) { blob($0, 0) })?.first
    }

    static func saveIcon(_ key: String, png: Data) {
        try? transaction {
            try run("INSERT OR REPLACE INTO icons (key, png, fetched_at) VALUES (?, ?, ?)", [key, png, Date().timeIntervalSince1970 * 1000])
        }
    }

    static func day(_ ms: Double) -> String {
        let f = DateFormatter()
        f.locale = Locale(identifier: "en_US_POSIX")
        f.dateFormat = "yyyy-MM-dd"
        return f.string(from: Date(timeIntervalSince1970: ms / 1000))
    }

    // ids come from the browser too; only allow UUID characters.
    private static func validate(_ id: String) throws {
        guard !id.isEmpty, id.allSatisfy({ $0.isHexDigit || $0 == "-" }) else { throw BadID() }
    }

    // MARK: SQLite

    private static let lock = NSRecursiveLock()  // one connection shared by the main thread and the search actor
    private static let connection: Result<OpaquePointer, Error> = Result { try open() }
    private static func db() throws -> OpaquePointer { try connection.get() }

    private static func open() throws -> OpaquePointer {
        var handle: OpaquePointer?
        let path = root.appendingPathComponent("memorynotes.sqlite").path
        guard sqlite3_open_v2(path, &handle, SQLITE_OPEN_READWRITE | SQLITE_OPEN_CREATE | SQLITE_OPEN_FULLMUTEX, nil) == SQLITE_OK,
              let handle else { throw SQLError(description: "can't open \(path)") }
        sqlite3_busy_timeout(handle, 5000)  // the app and the browser host may write at the same moment
        for pragma in ["PRAGMA journal_mode = WAL", "PRAGMA foreign_keys = ON"] {
            sqlite3_exec(handle, pragma, nil, nil, nil)
        }
        try migrate(handle)
        return handle
    }

    private static let schemaV1 = """
        CREATE TABLE folders (id TEXT PRIMARY KEY, name TEXT NOT NULL, parent_id TEXT REFERENCES folders (id) ON DELETE CASCADE);
        CREATE TABLE notes (
            id TEXT PRIMARY KEY, kind TEXT NOT NULL CHECK (kind IN ('app', 'url')), target TEXT NOT NULL,
            title TEXT NOT NULL DEFAULT '', body_md TEXT NOT NULL DEFAULT '',
            folder_id TEXT REFERENCES folders (id) ON DELETE SET NULL, pinned INTEGER NOT NULL DEFAULT 0,
            created_at REAL NOT NULL, updated_at REAL NOT NULL, deleted_at REAL);
        CREATE INDEX notes_kind_target ON notes (kind, target);
        CREATE TABLE snapshots (note_id TEXT NOT NULL REFERENCES notes (id) ON DELETE CASCADE, day TEXT NOT NULL,
            body_md TEXT NOT NULL, updated_at REAL NOT NULL, PRIMARY KEY (note_id, day));
        CREATE TABLE embeddings (note_id TEXT PRIMARY KEY REFERENCES notes (id) ON DELETE CASCADE, model TEXT NOT NULL,
            updated_at REAL NOT NULL, vector BLOB NOT NULL);
        CREATE TABLE tags (note_id TEXT NOT NULL REFERENCES notes (id) ON DELETE CASCADE, tag TEXT NOT NULL, PRIMARY KEY (note_id, tag));
        CREATE TABLE links (from_note TEXT NOT NULL REFERENCES notes (id) ON DELETE CASCADE,
            to_note TEXT NOT NULL REFERENCES notes (id) ON DELETE CASCADE, PRIMARY KEY (from_note, to_note));
        CREATE TABLE attachments (id TEXT PRIMARY KEY, note_id TEXT NOT NULL REFERENCES notes (id) ON DELETE CASCADE,
            kind TEXT NOT NULL, path TEXT NOT NULL, meta_json TEXT);
        CREATE TABLE icons (key TEXT PRIMARY KEY, png BLOB NOT NULL, fetched_at REAL NOT NULL);
        """

    /// Schema version lives in PRAGMA user_version. BEGIN IMMEDIATE + re-check, since the app and host may start together.
    static func migrate(_ handle: OpaquePointer) throws {  // internal for its test
        var imported = false
        try exec(handle, "BEGIN IMMEDIATE")
        do {
            if try userVersion(handle) < 1 {
                try exec(handle, schemaV1)
                imported = try importJSON(handle)
                try exec(handle, "PRAGMA user_version = 1")
            }
            if try userVersion(handle) < 2 {
                // Apple Intelligence's suggested title and tags per note version; kept apart from the user's own #tags.
                try exec(handle, """
                    CREATE TABLE suggestions (note_id TEXT PRIMARY KEY REFERENCES notes (id) ON DELETE CASCADE,
                        updated_at REAL NOT NULL, title TEXT NOT NULL, tags_json TEXT NOT NULL);
                    PRAGMA user_version = 2;
                    """)
            }
            if try userVersion(handle) < 3 {
                // Cloud sync (D31): dirty rows changed here and not yet pushed; sync_state keeps pull cursors.
                try exec(handle, """
                    ALTER TABLE notes ADD COLUMN dirty INTEGER NOT NULL DEFAULT 1;
                    ALTER TABLE snapshots ADD COLUMN dirty INTEGER NOT NULL DEFAULT 1;
                    CREATE INDEX notes_dirty ON notes (dirty) WHERE dirty = 1;
                    CREATE TABLE sync_state (key TEXT PRIMARY KEY, value TEXT NOT NULL);
                    PRAGMA user_version = 3;
                    """)
            }
            if try userVersion(handle) < 4 {
                // Colour labels, locked (encrypted) notes, and folders that sync (pinned and folder_id came with v1).
                try exec(handle, """
                    ALTER TABLE notes ADD COLUMN color TEXT;
                    ALTER TABLE notes ADD COLUMN locked INTEGER NOT NULL DEFAULT 0;
                    ALTER TABLE folders ADD COLUMN updated_at REAL NOT NULL DEFAULT 0;
                    ALTER TABLE folders ADD COLUMN deleted_at REAL;
                    ALTER TABLE folders ADD COLUMN dirty INTEGER NOT NULL DEFAULT 1;
                    PRAGMA user_version = 4;
                    """)
            }
            if try userVersion(handle) < 5 {
                // Pasted and dropped images (D53): the bytes are files in images/; a row per image so sync knows what to send.
                try exec(handle, """
                    CREATE TABLE images (id TEXT PRIMARY KEY, type TEXT NOT NULL, created_at REAL NOT NULL,
                        dirty INTEGER NOT NULL DEFAULT 1);
                    PRAGMA user_version = 5;
                    """)
            }
            if try userVersion(handle) < 6 {
                // Starred notes (D73), synced like pinned.
                try exec(handle, """
                    ALTER TABLE notes ADD COLUMN starred INTEGER NOT NULL DEFAULT 0;
                    PRAGMA user_version = 6;
                    """)
            }
            if try userVersion(handle) < 7 {
                // Ids are lowercase (D76). The Mac made uppercase ones, and the sync server's uuid columns return them
                // lowercase, so a sync pulled each note back as a second copy. Merge each pair (the newer edit wins), then
                // lowercase the rest. Rows pointing at a note move to its lowercase id first, so ON DELETE CASCADE takes
                // nothing when the extra copy goes; foreign keys are checked at COMMIT, once every id has moved.
                try exec(handle, """
                    PRAGMA defer_foreign_keys = ON;
                    DELETE FROM snapshots WHERE rowid IN (
                        SELECT l.rowid FROM snapshots u JOIN snapshots l ON l.note_id = lower(u.note_id) AND l.day = u.day
                        WHERE u.note_id <> l.note_id AND u.updated_at > l.updated_at);
                    UPDATE OR IGNORE snapshots SET note_id = lower(note_id) WHERE note_id <> lower(note_id);
                    DELETE FROM snapshots WHERE note_id <> lower(note_id);
                    UPDATE OR IGNORE embeddings SET note_id = lower(note_id) WHERE note_id <> lower(note_id);
                    DELETE FROM embeddings WHERE note_id <> lower(note_id);
                    UPDATE OR IGNORE suggestions SET note_id = lower(note_id) WHERE note_id <> lower(note_id);
                    DELETE FROM suggestions WHERE note_id <> lower(note_id);
                    UPDATE OR IGNORE tags SET note_id = lower(note_id) WHERE note_id <> lower(note_id);
                    DELETE FROM tags WHERE note_id <> lower(note_id);
                    UPDATE OR IGNORE links SET from_note = lower(from_note), to_note = lower(to_note)
                        WHERE from_note <> lower(from_note) OR to_note <> lower(to_note);
                    DELETE FROM links WHERE from_note <> lower(from_note) OR to_note <> lower(to_note);
                    UPDATE attachments SET note_id = lower(note_id) WHERE note_id <> lower(note_id);
                    UPDATE notes AS l SET kind = u.kind, target = u.target, title = u.title, body_md = u.body_md,
                        folder_id = u.folder_id, pinned = u.pinned, created_at = u.created_at, updated_at = u.updated_at,
                        deleted_at = u.deleted_at, dirty = u.dirty, color = u.color, locked = u.locked, starred = u.starred
                        FROM notes AS u WHERE u.id <> lower(u.id) AND l.id = lower(u.id) AND u.updated_at > l.updated_at;
                    DELETE FROM notes WHERE id <> lower(id) AND lower(id) IN (SELECT id FROM notes);
                    UPDATE notes SET id = lower(id) WHERE id <> lower(id);
                    UPDATE folders AS l SET name = u.name, updated_at = u.updated_at, deleted_at = u.deleted_at, dirty = u.dirty
                        FROM folders AS u WHERE u.id <> lower(u.id) AND l.id = lower(u.id) AND u.updated_at > l.updated_at;
                    UPDATE notes SET folder_id = lower(folder_id) WHERE folder_id <> lower(folder_id);
                    UPDATE folders SET parent_id = lower(parent_id) WHERE parent_id <> lower(parent_id);
                    DELETE FROM folders WHERE id <> lower(id) AND lower(id) IN (SELECT id FROM folders);
                    UPDATE folders SET id = lower(id) WHERE id <> lower(id);
                    PRAGMA user_version = 7;
                    """)
            }
            try exec(handle, "COMMIT")
        } catch {
            try? exec(handle, "ROLLBACK")
            throw error
        }
        if imported {
            // Keep the old files (renamed) rather than deleting the user's data.
            for name in ["notes", "history", "embeddings.json"] {
                let old = root.appendingPathComponent(name)
                try? FileManager.default.moveItem(at: old, to: old.appendingPathExtension("imported"))
            }
        }
    }

    /// One-time import of the pre-SQLite layout: notes/<id>.json, history/<id>/<day>.json, embeddings.json.
    private static func importJSON(_ handle: OpaquePointer) throws -> Bool {
        let fm = FileManager.default
        let notesDir = root.appendingPathComponent("notes")
        let files = (try? fm.contentsOfDirectory(at: notesDir, includingPropertiesForKeys: nil)) ?? []
        let notes = files.filter { $0.pathExtension == "json" }
            .compactMap { try? JSONDecoder().decode(Note.self, from: Data(contentsOf: $0)) }
            .filter { (try? validate($0.id)) != nil }
        guard !notes.isEmpty else { return false }
        for n in notes {
            try run(handle, "INSERT OR IGNORE INTO notes (id, kind, target, title, body_md, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
                    [n.id, n.kind.rawValue, n.target, n.label, n.text, n.createdAt, n.updatedAt])
            let history = root.appendingPathComponent("history").appendingPathComponent(n.id)
            for file in (try? fm.contentsOfDirectory(at: history, includingPropertiesForKeys: nil)) ?? [] where file.pathExtension == "json" {
                guard let s = try? JSONDecoder().decode(Note.self, from: Data(contentsOf: file)) else { continue }
                try run(handle, "INSERT OR IGNORE INTO snapshots (note_id, day, body_md, updated_at) VALUES (?, ?, ?, ?)",
                        [n.id, file.deletingPathExtension().lastPathComponent, s.text, s.updatedAt])
            }
        }
        struct OldVector: Decodable { let updatedAt: Double; let vector: [Float] }
        let ids = Set(notes.map(\.id))
        if let data = try? Data(contentsOf: root.appendingPathComponent("embeddings.json")),
           let old = try? JSONDecoder().decode([String: OldVector].self, from: data) {
            for (id, v) in old where ids.contains(id) {
                try run(handle, "INSERT OR IGNORE INTO embeddings (note_id, model, updated_at, vector) VALUES (?, ?, ?, ?)",
                        [id, embeddingModel, v.updatedAt, v.vector.withUnsafeBufferPointer { Data(buffer: $0) }])
            }
        }
        return true
    }

    private static func userVersion(_ handle: OpaquePointer) throws -> Int {
        var stmt: OpaquePointer?
        guard sqlite3_prepare_v2(handle, "PRAGMA user_version", -1, &stmt, nil) == SQLITE_OK else { throw error(handle) }
        defer { sqlite3_finalize(stmt) }
        return sqlite3_step(stmt) == SQLITE_ROW ? Int(sqlite3_column_int(stmt, 0)) : 0
    }

    private static func transaction(_ body: () throws -> Void) throws {
        lock.lock()
        defer { lock.unlock() }
        let handle = try db()
        try exec(handle, "BEGIN IMMEDIATE")
        do {
            try body()
            try exec(handle, "COMMIT")
        } catch {
            try? exec(handle, "ROLLBACK")
            throw error
        }
    }

    private static func exec(_ handle: OpaquePointer, _ sql: String) throws {
        guard sqlite3_exec(handle, sql, nil, nil, nil) == SQLITE_OK else { throw error(handle) }
    }

    private static func run(_ sql: String, _ args: [Any]) throws { try run(try db(), sql, args) }

    private static func run(_ handle: OpaquePointer, _ sql: String, _ args: [Any]) throws {
        let stmt = try prepare(handle, sql, args)
        defer { sqlite3_finalize(stmt) }
        guard sqlite3_step(stmt) == SQLITE_DONE else { throw error(handle) }
    }

    private static func query<T>(_ sql: String, _ args: [Any], _ row: (OpaquePointer) -> T) throws -> [T] {
        lock.lock()
        defer { lock.unlock() }
        let handle = try db()
        let stmt = try prepare(handle, sql, args)
        defer { sqlite3_finalize(stmt) }
        var rows: [T] = []
        while true {
            switch sqlite3_step(stmt) {
            case SQLITE_ROW: rows.append(row(stmt))
            case SQLITE_DONE: return rows
            default: throw error(handle)
            }
        }
    }

    private static func prepare(_ handle: OpaquePointer, _ sql: String, _ args: [Any]) throws -> OpaquePointer {
        var stmt: OpaquePointer?
        guard sqlite3_prepare_v2(handle, sql, -1, &stmt, nil) == SQLITE_OK, let stmt else { throw error(handle) }
        let transient = unsafeBitCast(-1, to: sqlite3_destructor_type.self)  // SQLite copies the value
        for (i, arg) in args.enumerated() {
            let index = Int32(i + 1)
            switch arg {
            case let s as String: sqlite3_bind_text(stmt, index, s, -1, transient)
            case let d as Double: sqlite3_bind_double(stmt, index, d)
            case let i as Int: sqlite3_bind_int64(stmt, index, Int64(i))
            case let data as Data: _ = data.withUnsafeBytes { sqlite3_bind_blob(stmt, index, $0.baseAddress, Int32($0.count), transient) }
            case is NSNull: sqlite3_bind_null(stmt, index)
            default: sqlite3_finalize(stmt); throw SQLError(description: "unsupported bind \(type(of: arg))")
            }
        }
        return stmt
    }

    private static func error(_ handle: OpaquePointer) -> SQLError {
        SQLError(description: String(cString: sqlite3_errmsg(handle)))
    }

    private static func note(_ row: OpaquePointer) -> Note {
        Note(id: text(row, 0), kind: Note.Kind(rawValue: text(row, 1)) ?? .url, target: text(row, 2), label: text(row, 3),
             text: text(row, 4), createdAt: sqlite3_column_double(row, 5), updatedAt: sqlite3_column_double(row, 6),
             pinned: sqlite3_column_int(row, 7) != 0, starred: sqlite3_column_int(row, 11) != 0,
             folderID: sqlite3_column_type(row, 8) == SQLITE_NULL ? nil : text(row, 8),
             color: NoteColor(rawValue: text(row, 9)), locked: sqlite3_column_int(row, 10) != 0)
    }

    private static func text(_ row: OpaquePointer, _ column: Int32) -> String {
        sqlite3_column_text(row, column).map { String(cString: $0) } ?? ""
    }

    private static func blob(_ row: OpaquePointer, _ column: Int32) -> Data {
        guard let bytes = sqlite3_column_blob(row, column) else { return Data() }
        return Data(bytes: bytes, count: Int(sqlite3_column_bytes(row, column)))
    }

    private static func floats(_ data: Data) -> [Float] {
        var out = [Float](repeating: 0, count: data.count / MemoryLayout<Float>.size)
        _ = out.withUnsafeMutableBytes { data.copyBytes(to: $0) }  // copy: blob bytes needn't be Float-aligned
        return out
    }
}
