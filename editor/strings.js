// The editor's interface text, for translating (D91): every t("…") and N("…") in src/index.js, and the shortcuts list.
// `node strings.js` prints them; test.js checks every locale in src/locales has them all, placeholders intact.
import { readFileSync } from "node:fs";
import { shortcuts } from "./src/shortcuts.js";

export function editorStrings() {
  const source = ["./src/index.js", "./src/shortcuts.js"].map((f) => readFileSync(new URL(f, import.meta.url), "utf8")).join("\n");
  const found = new Set([...source.matchAll(/\b[tN]\("((?:[^"\\]|\\.)*)"/g)].map((m) => JSON.parse(`"${m[1]}"`)));
  for (const { group, action } of shortcuts) found.add(group).add(action);
  return [...found].sort();
}

if (process.argv[1] && import.meta.url.endsWith(process.argv[1].split("/").pop())) {
  console.log(JSON.stringify(editorStrings(), null, 1));
}
