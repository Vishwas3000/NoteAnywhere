// After `vite build`: write shortcuts.json for the Mac Info panel, and shortcuts.<language>.json translated (D91),
// and copy the bundle into the extension.
import { cpSync, writeFileSync } from "node:fs";
import { shortcuts } from "./src/shortcuts.js";
import { TABLES } from "./src/i18n.js";

writeFileSync("dist/shortcuts.json", JSON.stringify(shortcuts, null, 2) + "\n");
for (const [language, table] of Object.entries(TABLES)) {
  const translated = shortcuts.map((s) => ({ ...s, group: table[s.group] ?? s.group, keys: table[s.keys] ?? s.keys, action: table[s.action] ?? s.action }));
  writeFileSync(`dist/shortcuts.${language}.json`, JSON.stringify(translated, null, 2) + "\n");
}
cpSync("dist", "../extension/editor", { recursive: true, filter: (f) => !/shortcuts\.[\w-]+\.json$/.test(f) });  // those are the Mac's
