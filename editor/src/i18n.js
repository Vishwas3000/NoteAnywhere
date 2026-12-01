// The editor's text in its host's language (D91). Keys are the English text, as in the apps' String Catalog, and text
// without a translation stays English. %@ and %lld are filled in order; %1$@, %2$lld… by position.
import de from "./locales/de.json" with { type: "json" };
import es from "./locales/es.json" with { type: "json" };
import fr from "./locales/fr.json" with { type: "json" };
import ja from "./locales/ja.json" with { type: "json" };
import ko from "./locales/ko.json" with { type: "json" };
import ptBR from "./locales/pt-BR.json" with { type: "json" };
import zhHans from "./locales/zh-Hans.json" with { type: "json" };

export const TABLES = { de, es, fr, ja, ko, "pt-BR": ptBR, "zh-Hans": zhHans };
let table = {}, language = "en";

/** "pt-PT" and "pt" use Brazilian Portuguese; Traditional Chinese has no table, so it stays English. */
export function setLanguage(tag = "") {
  const [base] = tag.replace("_", "-").split("-");
  const key = base === "zh" ? (/Hant|TW|HK|MO/i.test(tag) ? "" : "zh-Hans") : base === "pt" ? "pt-BR" : base;
  table = TABLES[key] ?? {};
  language = TABLES[key] ? key : "en";
}

/** The language in use, for Intl's dates and names. */
export const lang = () => language;

export function t(text, ...args) {
  let next = 0;
  return (table[text] ?? text).replace(/%(?:(\d+)\$)?(?:@|lld)/g, (_, n) => String(args[n ? n - 1 : next++]));
}

/** Marks English kept in the editor's data (a toolbar name, a menu label), translated with t() where it's shown. */
export const N = (text) => text;
