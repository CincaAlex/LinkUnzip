// The archives LinkUnzip opens, shown on the popup's first screen and on the welcome page. A zip
// is known by what is inside it, not by its name, so the zips under other names open too. When
// the engine learns a format, it moves from the last group up into the ones above.

import { h } from "./dom.js";
import { t } from "./i18n.js";

const ARCHIVES = [
  { title: () => t("Zip archives"), items: () => [".zip", t("over 4 GB"), t("password"), t("zip in zip")] },
  { title: () => t("Zips under another name"), items: () => [".jar", ".apk", ".docx", ".xlsx", ".pptx", ".whl", ".epub", ".vsix"] },
  { title: () => t("Coming next"), items: () => [".7z", ".rar", ".tar", ".tar.gz", ".gz", ".iso"], soon: true },
];

/** The few the popup shows before the list is opened. */
export const ARCHIVES_SHORT = [".zip", ".jar", ".apk", ".docx"];

export const archiveChip = (text) => h("span", { class: "fmt-chip" }, text);

/** Each group as `<div class="{cls}">`: its name and its formats ("soon" on the last one). */
export function archiveGroups(cls) {
  return ARCHIVES.map((g) =>
    h("div", { class: g.soon ? `${cls} soon` : cls }, h("p", { class: "fmt-title" }, g.title()), h("p", { class: "fmt-chips" }, ...g.items().map(archiveChip))),
  );
}
