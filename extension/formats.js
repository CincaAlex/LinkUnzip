// The archives LinkUnzip opens, shown on the popup's first screen and on the welcome page. An
// archive is known by what is inside it, not by its name, so the zips under other names open too.

import { h } from "./dom.js";
import { t } from "./i18n.js";

const ARCHIVES = [
  { title: () => t("Zip archives"), items: () => [".zip", t("over 4 GB"), t("password"), t("zip in zip")] },
  { title: () => t("Other archives"), items: () => [".7z", ".rar", ".tar", ".tar.gz", ".gz", ".iso"] },
  { title: () => t("Archives in parts"), items: () => [".zip.001", ".z01", ".7z.001", ".part1.rar", ".r00"] },
  { title: () => t("Zips under another name"), items: () => [".jar", ".apk", ".docx", ".xlsx", ".pptx", ".whl", ".epub", ".vsix"] },
];

/** The few the popup shows before the list is opened. */
export const ARCHIVES_SHORT = [".zip", ".7z", ".rar", ".tar.gz"];

export const archiveChip = (text) => h("span", { class: "fmt-chip" }, text);

/** Each group as `<div class="{cls}">`: its name and its formats. */
export function archiveGroups(cls) {
  return ARCHIVES.map((g) => h("div", { class: cls }, h("p", { class: "fmt-title" }, g.title()), h("p", { class: "fmt-chips" }, ...g.items().map(archiveChip))));
}
