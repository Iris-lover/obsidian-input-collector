import type { Vault } from "obsidian";

export const WECHAT_ARTICLE_LAYOUT = "wechat-article-layout";
const SAFE_TAGS = new Set(
  "article section div p span br hr h1 h2 h3 h4 h5 h6 strong b em i u s del ins sub sup small blockquote pre code ul ol li dl dt dd figure figcaption table caption colgroup col thead tbody tfoot tr th td a img".split(" "),
);
const OMIT_TAGS = new Set("script style noscript iframe svg template object embed link input button audio video".split(" "));
const SAFE_STYLE = /^(?:margin(?:-(?:top|right|bottom|left))?|padding(?:-(?:top|right|bottom|left))?|border(?:-(?:top|right|bottom|left|color|style|width|radius))?|background-color|color|font(?:-(?:family|size|weight|style))?|line-height|letter-spacing|text-(?:align|indent|decoration)|white-space|word-break|overflow-wrap|vertical-align|width|max-width|height|max-height|box-sizing|display|flex(?:-direction|-wrap|-grow|-shrink|-basis)?|justify-content|align-items|align-self|gap|row-gap|column-gap|list-style-type)$/;

export interface ArticleImage {
  remote: string;
  local?: string;
}

export function articleWebUrl(raw: string, source: string): string {
  if (!raw.trim()) return "";
  try {
    const url = new URL(raw, source);
    return url.protocol === "https:" || url.protocol === "http:" ? url.href : "";
  } catch {
    return "";
  }
}

function copyStyles(from: HTMLElement, to: HTMLElement): void {
  for (const property of Array.from(from.style)) {
    const value = from.style.getPropertyValue(property);
    if (SAFE_STYLE.test(property) && !/[\\()]/.test(value.replace(/(?:rgba?|hsla?)\([\d\s.,%/-]+\)/gi, ""))) {
      to.style.setProperty(property, value);
    }
  }
}

function copyArticleNode(
  node: Node,
  target: Document,
  resolveImage: (element: Element) => ArticleImage | undefined,
  source: string,
  vault?: Vault,
): Node | null {
  if (node.nodeType === Node.TEXT_NODE) return target.createTextNode(node.textContent ?? "");
  if (node.nodeType !== Node.ELEMENT_NODE) return null;
  const original = node as HTMLElement;
  const tag = original.tagName.toLowerCase();
  if (OMIT_TAGS.has(tag)) return null;
  if (!SAFE_TAGS.has(tag)) {
    const fragment = target.createDocumentFragment();
    copyChildren(original, fragment);
    return fragment;
  }

  const element = target.createElement(tag);
  copyStyles(original, element);
  for (const attribute of ["start", "colspan", "rowspan", "span", "width", "height"]) {
    const value = original.getAttribute(attribute);
    if (value && /^\d{1,4}$/.test(value)) element.setAttribute(attribute, value);
  }
  if (tag === "a") {
    const link = articleWebUrl(original.getAttribute("href") ?? "", source);
    if (link) {
      element.setAttribute("href", link);
      element.setAttribute("rel", "noopener noreferrer");
    }
  }
  if (tag === "img") {
    const image = resolveImage(original);
    if (!image) return null;
    if (vault) {
      const file = image.local ? vault.getFileByPath(image.local) : null;
      element.setAttribute("referrerpolicy", "no-referrer");
      element.setAttribute("src", file ? vault.getResourcePath(file) : image.remote);
      element.style.setProperty("max-width", "100%");
    } else {
      element.setAttribute("src", image.remote);
      if (image.local) element.setAttribute("data-vault-image", image.local);
    }
    element.setAttribute("alt", original.getAttribute("alt") ?? "");
  } else {
    copyChildren(original, element);
  }
  return element;

  function copyChildren(from: Node, to: Node): void {
    for (const child of Array.from(from.childNodes)) {
      const safe = copyArticleNode(child, target, resolveImage, source, vault);
      if (safe) to.appendChild(safe);
    }
  }
}

export function serializeArticleLayout(root: Element, images: Map<Element, ArticleImage>, source: string): string {
  const container = root.ownerDocument.createElement("div");
  const content = copyArticleNode(root, root.ownerDocument, image => images.get(image), source);
  if (content) container.appendChild(content);
  if (!container.textContent?.trim() && !container.querySelector("img")) return "";
  return ["```" + WECHAT_ARTICLE_LAYOUT, JSON.stringify(container.innerHTML), "```"].join("\n");
}

export function renderArticleLayout(markup: string, container: HTMLElement, vault: Vault): void {
  let html: unknown;
  try {
    html = JSON.parse(markup);
  } catch {
    container.textContent = "无法显示微信公众号文章排版";
    return;
  }
  if (typeof html !== "string") return;
  // A detached template keeps images inert until their vault paths have been resolved.
  const template = container.ownerDocument.createElement("template");
  template.innerHTML = html;
  container.classList.add("wechat-article-layout");
  for (const child of Array.from(template.content.childNodes)) {
    const safe = copyArticleNode(child, container.ownerDocument, image => {
      const remote = articleWebUrl(image.getAttribute("src") ?? "", "https://mp.weixin.qq.com");
      if (!remote) return undefined;
      return { remote, local: image.getAttribute("data-vault-image") ?? undefined };
    }, "https://mp.weixin.qq.com", vault);
    if (safe) container.appendChild(safe);
  }
}
