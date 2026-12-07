import { requestUrl, TFile } from "obsidian";
import type WeChatChannelsImporterPlugin from "./main";
import { ensureFolder } from "./importer";
import { articleWebUrl, serializeArticleLayout, WECHAT_ARTICLE_LAYOUT, type ArticleImage } from "./wechat-article-layout";
import { formatDateTime, joinVaultPath, parseCreatedAt, sanitizeFilename, yamlString } from "./utils";

const ARTICLE_ORIGIN = "https://mp.weixin.qq.com";

export function extractWeChatArticleLink(input: string): string | null {
  const match = input.match(/https?:\/\/mp\.weixin\.qq\.com\/s(?:\/[\w-]+)?(?=[?\s#<>()\[\]，。！？]|$)(?:\?[^\s#<>()\[\]，。！？]*)?/i);
  if (!match) return null;
  const url = new URL(match[0].replace(/\\&|&amp;/g, "&"));
  url.protocol = "https:";
  if (url.pathname === "/s" && !articleIdentity(url)) return null;
  return url.href;
}

function articleIdentity(url: URL): string | null {
  const params = new URLSearchParams();
  for (const field of ["__biz", "mid", "idx", "sn"]) {
    const value = url.searchParams.get(field);
    if (!value) return null;
    params.set(field, value);
  }
  return `${ARTICLE_ORIGIN}/s?${params}`;
}

function markdownText(value: string): string {
  return value.replace(/&/g, "&amp;").replace(/</g, "&lt;")
    .replace(/[\\`*_{}\[\]~#!>|]/g, "\\$&");
}

function markdownUrl(url: string): string {
  return url.replaceAll("(", "%28").replaceAll(")", "%29");
}

async function downloadImage(url: string, source: string): Promise<{ extension: string; data: ArrayBuffer }> {
  const imageUrl = new URL(url);
  if (imageUrl.protocol !== "https:" || !/^mmbiz\.qpic\.cn$/i.test(imageUrl.hostname)) {
    throw new Error("图片不在微信图片 CDN 上");
  }
  const response = await requestUrl({ url, headers: { Referer: source }, throw: false });
  const type = Object.entries(response.headers).find(([name]) => name.toLowerCase() === "content-type")?.[1];
  const format = /^image\/(jpeg|png|gif|webp|avif)(?:\s*;|$)/i.exec(type ?? "")?.[1].toLowerCase();
  if (response.status !== 200 || !format || !response.arrayBuffer.byteLength) throw new Error("图片读取失败");
  return { extension: format === "jpeg" ? "jpg" : format, data: response.arrayBuffer };
}

async function fetchArticle(url: string): Promise<string> {
  const response = await requestUrl({
    url,
    headers: { Accept: "text/html,application/xhtml+xml", "Accept-Language": "zh-CN,zh;q=0.9" },
    throw: false,
  });
  if (response.status !== 200) throw new Error(`读取微信公众号文章失败（HTTP ${response.status}）`);
  return response.text;
}

export async function runWeChatArticleImport(
  plugin: WeChatChannelsImporterPlugin,
  input: string,
  category: string,
  downloadImages: boolean,
  onProgress: (message: string) => void,
  savedHtml?: File,
  saveLayoutCopy = false,
): Promise<{ note: TFile; reused: boolean; remoteImages: number }> {
  const source = extractWeChatArticleLink(input);
  if (!source) throw new Error("请输入有效的微信公众号文章链接");
  const { app, settings } = plugin;
  const { vault } = app;
  const openExisting = async (key: string) => {
    const record = settings.importedSources[key];
    const file = record && vault.getAbstractFileByPath(record.notePath);
    if (!(file instanceof TFile)) return null;
    if (saveLayoutCopy && !(await vault.read(file)).includes("\n```" + WECHAT_ARTICLE_LAYOUT + "\n")) return null;
    await app.workspace.getLeaf(true).openFile(file);
    return { note: file, reused: true, remoteImages: 0 };
  };
  const sourceUrl = new URL(source);
  const linkKey = articleIdentity(sourceUrl) ?? ARTICLE_ORIGIN + sourceUrl.pathname;
  const existing = await openExisting(linkKey);
  if (existing) return existing;

  onProgress(savedHtml ? "正在读取本地文章网页…" : "正在读取微信公众号文章…");
  const html = savedHtml ? await savedHtml.text() : await fetchArticle(source);
  const doc = new DOMParser().parseFromString(html, "text/html");
  const meta = (name: string) => doc.querySelector(`meta[property="${name}"]`)?.getAttribute("content")?.trim() ?? "";
  if (doc.querySelector("#js_verify, #verify_btn") || doc.title.includes("环境异常")) {
    throw new Error("微信要求访问验证。你可以在浏览器中正常打开原文后，保存网页 HTML，再从「本地网页」导入");
  }
  const title = doc.querySelector("#activity-name")?.textContent?.trim() || meta("og:title");
  const root = doc.querySelector("#js_content");
  if (!title || !root) throw new Error("微信未返回文章正文。请确认文章可公开访问，并从微信重新复制文章链接");
  const canonical = extractWeChatArticleLink(meta("og:url"));
  const canonicalUrl = canonical ? new URL(canonical) : null;
  const canonicalKey = canonicalUrl
    ? articleIdentity(canonicalUrl) ?? ARTICLE_ORIGIN + canonicalUrl.pathname
    : null;
  const key = canonicalKey ?? linkKey;
  if (savedHtml && canonicalUrl && key !== linkKey && canonicalUrl.pathname !== "/s" && sourceUrl.pathname !== "/s") {
    throw new Error("所选网页与粘贴的文章链接不一致");
  }
  if (key !== linkKey) {
    const duplicate = await openExisting(key);
    if (duplicate) return duplicate;
  }
  const author = doc.querySelector("#js_author_name")?.textContent?.trim() ?? "";
  const account = doc.querySelector("#js_name")?.textContent?.trim() || meta("og:article:author") || meta("article:author");
  const timestamp = /\b(?:var\s+)?(?:ct|createTime)\s*=\s*["']?(\d{10,13})(?!\d)/.exec(html)?.[1];
  const published = (timestamp && parseCreatedAt(timestamp)?.toLocaleDateString("sv-SE", { timeZone: "Asia/Shanghai" }))
    || doc.querySelector("#publish_time")?.textContent?.trim() || "";

  const folder = joinVaultPath(settings.defaultFolder, category);
  const imageFolder = joinVaultPath(settings.defaultFolder, "_attachments/wechat-articles");
  await ensureFolder(app, folder);
  const images = new Map<Element, ArticleImage>();
  const imageLinks = new Map<string, ArticleImage>();
  let remoteImages = 0;
  const created: TFile[] = [];
  const prefix = `[公众号]${sanitizeFilename(title, 75)}`;
  let notePath = joinVaultPath(folder, prefix + ".md");
  for (let index = 2; vault.getAbstractFileByPath(notePath); index += 1) {
    notePath = joinVaultPath(folder, `${prefix} ${index}.md`);
  }

  let note: TFile;
  try {
    const imageNodes = Array.from(root.querySelectorAll("img"));
    const digest = downloadImages && imageNodes.length
      ? await crypto.subtle.digest("SHA-256", new TextEncoder().encode(key)) : null;
    const imagePrefix = digest ? Array.from(new Uint8Array(digest).slice(0, 12), b => b.toString(16).padStart(2, "0")).join("") : "";
    for (const [index, image] of imageNodes.entries()) {
      const url = articleWebUrl(image.getAttribute("data-src") || image.getAttribute("src") || "", source);
      if (!url) continue;
      let attachment = imageLinks.get(url);
      if (!attachment) {
        attachment = { remote: url };
        if (downloadImages) {
          onProgress(`正在保存文章图片 ${index + 1}/${imageNodes.length}…`);
          try {
            const { extension, data } = await downloadImage(url, ARTICLE_ORIGIN + "/");
            await ensureFolder(app, imageFolder);
            const path = joinVaultPath(imageFolder, `${imagePrefix}-${index + 1}.${extension}`);
            const existingImage = vault.getAbstractFileByPath(path);
            if (!(existingImage instanceof TFile)) created.push(await vault.createBinary(path, data));
            attachment.local = path;
          } catch {
            remoteImages += 1;
          }
        }
        imageLinks.set(url, attachment);
      }
      images.set(image, attachment);
    }

    const body = serializeArticleLayout(root, images, source);
    if (!body) throw new Error("这篇文章的网页正文为空，请在微信中查看原文");
    onProgress("正在创建公众号文章笔记…");
    note = await vault.create(notePath, [
      "---",
      `title: ${yamlString(title)}`,
      `platform: ${yamlString("微信公众号")}`,
      `account: ${yamlString(account)}`,
      `author: ${yamlString(author || account)}`,
      `date: ${yamlString(published)}`,
      `source: ${yamlString(canonical || source)}`,
      `category: ${yamlString(category)}`,
      `imported_at: ${yamlString(formatDateTime(new Date()))}`,
      "---", "", `# ${markdownText(title)}`, "",
      `[在微信中打开原文](${markdownUrl(canonical || source)})`, "", body, "",
    ].join("\n"));
  } catch (error) {
    await Promise.allSettled(created.map(file => app.fileManager.trashFile(file)));
    throw error;
  }

  const record = { notePath: note.path, importedAt: new Date().toISOString() };
  settings.importedSources[key] = record;
  settings.importedSources[linkKey] = record;
  settings.lastCategory = category;
  await plugin.saveSettings();
  await app.workspace.getLeaf(true).openFile(note);
  return { note, reused: false, remoteImages };
}
