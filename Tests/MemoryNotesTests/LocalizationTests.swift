import Foundation
import Testing

/// app/Localizable.xcstrings, the String Catalog the Mac and iPhone apps share (D90): every language the apps list has
/// every string, and keeps its English key's format specifiers, so no value goes missing or lands in the wrong place.
@Test func everyLanguageHasEveryStringWithItsPlaceholders() throws {
    let repo = URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
    let data = try Data(contentsOf: repo.appendingPathComponent("app/Localizable.xcstrings"))
    let catalog = try #require(try JSONSerialization.jsonObject(with: data) as? [String: Any])
    let strings = try #require(catalog["strings"] as? [String: [String: Any]])
    let plist = try #require(NSDictionary(contentsOf: repo.appendingPathComponent("Info.plist")))
    let languages = try #require(plist["CFBundleLocalizations"] as? [String]).filter { $0 != "en" }
    #expect(languages.count == 7)

    // "%@", "%lld", "%2$@" … by type and count; positions may differ between languages.
    func specifiers(_ text: String) -> [String] {
        text.matches(of: #/%(?:\d+\$)?(@|lld|ld|d|f|\.\d+f)/#).map { String($0.output.1) }.sorted()
    }
    for (key, entry) in strings where entry["shouldTranslate"] as? Bool != false && entry["extractionState"] as? String != "stale" {
        let localizations = entry["localizations"] as? [String: [String: Any]] ?? [:]
        for language in languages {
            guard let value = (localizations[language]?["stringUnit"] as? [String: Any])?["value"] as? String else {
                Issue.record("\(language) has no translation of \"\(key)\"")
                continue
            }
            #expect(specifiers(value) == specifiers(key), "\(language): \"\(value)\" for \"\(key)\"")
        }
    }
}
