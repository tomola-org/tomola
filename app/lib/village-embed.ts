import { escapeHtml as h } from "./html-attribute";
import type { FeedItem } from "./feed-xml";
import type { Lang } from "./languages";
import { THEME_COLORS, type ColorScheme } from "./theme-colors";

export function villageEmbedCode(url: string, name: string): string {
  return `<iframe src="${h(url)}" title="${h(name)}" loading="lazy" style="width:100%;height:480px;border:0"></iframe>`;
}

type EmbedPage = {
  lang: Lang;
  theme: ColorScheme;
  name: string;
  url: string;
  guideUrl: string;
  items: readonly FeedItem[];
  empty: string;
  visit: string;
};

export function renderVillageEmbed({ lang, theme, name, url, guideUrl, items, empty, visit }: EmbedPage): string {
  const link = (href: string, label: string) => `<a href="${h(href)}" target="_blank" rel="noopener">${h(label)}</a>`;
  const dates = new Intl.DateTimeFormat(lang, { dateStyle: "medium", timeZone: "UTC" });
  const list = items.length ? `<ul>${items.map(item =>
    `<li>${link(item.link, item.title)}<p><time datetime="${h(item.pubDate.toISOString())}">${h(dates.format(item.pubDate))}</time> · <bdi>${h(item.creator)}</bdi></p></li>`,
  ).join("\n")}</ul>` : `<p>${h(empty)}</p>`;
  return `<!doctype html>
<!-- Recent village topics for embedding on another website. Guide: ${h(guideUrl)} -->
<html lang="${h(lang)}" dir="auto">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${h(name)}</title>
<style>
:root{color-scheme:${theme}}
body{margin:0;padding:1rem;font:16px/1.5 system-ui,sans-serif;color:${theme === "dark" ? "#e1e1e1" : "#171717"};background:${THEME_COLORS[theme]};overflow-wrap:anywhere}
h1{font-size:1.25rem;margin:0 0 .75rem}a{color:inherit}ul{list-style:none;padding:0;margin:0}li{padding:.75rem 0;border-top:1px solid color-mix(in srgb,currentColor 20%,transparent)}li p{margin:.2rem 0 0;font-size:.875rem}footer{margin-top:1rem}
</style>
</head>
<body>
<main>
<h1>${link(url, name)}</h1>
${list}
<footer>${link(url, visit)}</footer>
</main>
</body>
</html>
`;
}
