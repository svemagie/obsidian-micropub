/**
 * Publisher.ts
 *
 * Orchestrates a full publish flow:
 *   1. Parse the active note's frontmatter + body
 *   2. Upload any local images to the media endpoint
 *   3. Build the Micropub properties object
 *   4. POST to the Micropub endpoint
 *   5. Optionally write the returned URL back to frontmatter
 *
 * Garden tag mapping:
 *   Obsidian tags #garden/plant → gardenStage: "plant" in properties
 *   The blog reads this as `gardenStage` frontmatter, so the Indiekit
 *   Micropub server must be configured to pass through unknown properties.
 */

import { App, TFile, parseFrontMatterAliases, parseYaml, stringifyYaml } from "obsidian";
import type { MicropubSettings, GardenStage, PublishResult } from "./types";
import { MicropubClient } from "./MicropubClient";
import { convertObsidianMarkup, findLocalImages, isRemote, protectCode } from "./markdown";
import { t } from "./i18n";

const GARDEN_TAG_PREFIX = "garden/";

export class Publisher {
  private client: MicropubClient;

  constructor(
    private readonly app: App,
    private readonly settings: MicropubSettings,
  ) {
    this.client = new MicropubClient(
      () => settings.micropubEndpoint,
      () => settings.mediaEndpoint,
      () => settings.accessToken,
    );
  }

  /** Publish the given file. Returns PublishResult. */
  async publish(file: TFile, syndicateToOverride?: string[]): Promise<PublishResult> {
    const raw = await this.app.vault.read(file);
    const { frontmatter, body } = this.parseFrontmatter(raw);

    // Determine if this is an update (post already has a URL) or new post
    const existingUrl: string | undefined =
      frontmatter["mp-url"] != null ? String(frontmatter["mp-url"])
      : frontmatter["url"] != null  ? String(frontmatter["url"])
      : undefined;

    // Drop %%comments%% first, so nothing inside them is uploaded or sent
    const { text, restore } = protectCode(body);

    // Upload local images and rewrite markdown references
    const { content: processedBody, uploadedUrls, failed } =
      await this.processImages(text, file.path, restore);
    if (failed.length > 0) {
      // Send nothing rather than a post with broken images
      return {
        success: false,
        error: t("errorImages", { files: failed.join(", ") }),
      };
    }

    // Resolve [[WikiLinks]] in body to blog URLs
    const linkedBody = restore(
      convertObsidianMarkup(this.resolveWikilinks(processedBody, file.path)),
    );

    // Build Micropub properties
    const properties = this.buildProperties(frontmatter, linkedBody, uploadedUrls, file.basename, file.path, Boolean(existingUrl), syndicateToOverride);

    let result: PublishResult;

    if (existingUrl) {
      // Update existing post
      const replace: Record<string, unknown[]> = {};
      for (const [k, v] of Object.entries(properties)) {
        replace[k] = Array.isArray(v) ? v : [v];
      }
      result = await this.client.updatePost(existingUrl, replace);
    } else {
      // Create new post
      result = await this.client.createPost(properties);
    }

    // Write URL (and syndication targets) back to frontmatter
    if (result.success && this.settings.writeUrlToFrontmatter) {
      if (result.url) {
        await this.writeUrlToNote(file, raw, result.url, syndicateToOverride);
      } else if (syndicateToOverride !== undefined) {
        // No URL returned but we still want to record the syndication targets
        await this.writeSyndicateToNote(file, raw, syndicateToOverride);
      }
    }

    return result;
  }

  // ── Property builder ─────────────────────────────────────────────────────

  private buildProperties(
    fm: Record<string, unknown>,
    body: string,
    uploadedUrls: string[],
    basename: string,
    filePath: string,
    isUpdate: boolean,
    syndicateToOverride?: string[],
  ): Record<string, unknown> {
    const props: Record<string, unknown> = {};

    // ── Post type detection ───────────────────────────────────────────────
    // Interaction posts (bookmark, like, reply, repost) have no body content.
    // For those, only include content if the note body is non-empty (i.e. a comment/quote).
    // Keep the indentation of the first line: four spaces make it code.
    const trimmedBody = body
      .replace(/^(?:[ \t]*\r?\n)+/, "")
      .replace(/^ {1,3}(?! )/, "")
      .trimEnd();

    // ── Interaction URL properties ────────────────────────────────────────
    // Support both camelCase (Obsidian-friendly) and hyphenated (Micropub-spec).
    const bookmarkOf = fm["bookmarkOf"] ?? fm["bookmark-of"];
    const likeOf     = fm["likeOf"]     ?? fm["like-of"];
    const inReplyTo  = fm["inReplyTo"]  ?? fm["in-reply-to"];
    const repostOf   = fm["repostOf"]   ?? fm["repost-of"];

    if (bookmarkOf) props["bookmark-of"] = [String(bookmarkOf)];
    if (likeOf)     props["like-of"]     = [String(likeOf)];
    if (inReplyTo)  props["in-reply-to"] = [String(inReplyTo)];
    if (repostOf)   props["repost-of"]   = [String(repostOf)];

    // Content — omit for bare likes/reposts with no body text
    const isInteractionWithoutBody =
      (likeOf || repostOf) && !trimmedBody;
    if (!isInteractionWithoutBody) {
      props["content"] = [trimmedBody];
    }

    // ── Standard properties ───────────────────────────────────────────────

    // Post type — explicit `postType` field takes priority over auto-detection.
    // Set this in your Obsidian template so the post type is declared up front:
    //   postType: article  → always publishes as article (sets `name`)
    //   postType: note     → always publishes as note (skips `name`)
    //   (absent)           → auto-detect: has title → article, otherwise → note
    const postType = fm["postType"] ?? fm["posttype"] ?? fm["post-type"] ?? fm["type"];
    const isArticle =
      postType === "article" ||
      (!postType && Boolean(fm["title"] ?? fm["name"]));

    if (isArticle) {
      // Use explicit title/name, or fall back to the note filename (without extension)
      const titleValue = fm["title"] ?? fm["name"] ?? basename;
      props["name"] = [String(titleValue)];
    }

    // Summary / excerpt
    if (fm["summary"] ?? fm["excerpt"]) {
      props["summary"] = [String(fm["summary"] ?? fm["excerpt"])];
    }

    // Published date — prefer `created` (Obsidian default), fall back to `date`.
    // Date-only strings (YYYY-MM-DD) are parsed as UTC midnight by the Date
    // constructor; append the current local time so the published timestamp
    // reflects when the post was actually sent.
    const rawDate = fm["created"] ?? fm["date"];
    if (rawDate) {
      const dateStr = String(rawDate);
      let published: Date;
      if (/^\d{4}-\d{2}-\d{2}$/.test(dateStr)) {
        // Date-only: combine with current local time
        const now = new Date();
        published = new Date(
          `${dateStr}T${String(now.getHours()).padStart(2, "0")}:${String(now.getMinutes()).padStart(2, "0")}:${String(now.getSeconds()).padStart(2, "0")}`,
        );
      } else {
        published = new Date(dateStr);
      }
      props["published"] = [published.toISOString()];
    }

    // Categories from frontmatter `category` AND `tags` (excluding garden/* tags).
    // Merge both fields — `tags` may contain garden/* stages while `category`
    // holds the actual topic categories sent to Micropub.
    const rawTags = [
      ...this.resolveArray(fm["tags"]),
      ...this.resolveArray(fm["category"]),
    ];
    const gardenStageFromTags = this.extractGardenStage(rawTags);
    const normalTags = rawTags.filter(
      (t) => !t.startsWith(GARDEN_TAG_PREFIX) && t !== "garden",
    );
    if (normalTags.length > 0) {
      props["category"] = [...new Set(normalTags)];
    }

    // Garden stage — prefer explicit `gardenStage` frontmatter property,
    // fall back to extracting from #garden/* tags.
    // Send as camelCase `gardenStage` so Indiekit writes it directly to
    // frontmatter without needing a preset property mapping for `garden-stage`.
    if (this.settings.mapGardenTags) {
      const gardenStage =
        (fm["gardenStage"] as string | undefined) ?? gardenStageFromTags;
      if (gardenStage) {
        props["gardenStage"] = [gardenStage];
        // Pass through the evergreen date so Indiekit writes it to the blog post.
        // On first promotion evergreen-since is not in the note yet (writeUrlToNote
        // stamps it after publish), so we fall back to today to ensure Indiekit
        // writes evergreen-since immediately — without it the recentEvergreens
        // collection filter silently drops the post.
        if (gardenStage === "evergreen") {
          const evergreenSince =
            (fm["evergreen-since"] as string | undefined) ??
            new Date().toISOString().slice(0, 10);
          props["evergreen-since"] = [evergreenSince];
        }
      }
    }

    // Syndication targets
    // When the dialog was shown, syndicateToOverride contains the user's selection
    // and takes precedence over frontmatter + settings defaults.
    // Support both camelCase (mpSyndicateTo) used in existing blog posts and mp-syndicate-to.
    const allSyndicateTo = syndicateToOverride !== undefined
      ? syndicateToOverride
      : [
          ...new Set([
            ...this.settings.defaultSyndicateTo,
            ...this.resolveArray(fm["mp-syndicate-to"] ?? fm["mpSyndicateTo"]),
          ]),
        ];
    if (allSyndicateTo.length > 0) {
      props["mp-syndicate-to"] = allSyndicateTo;
    }

    // Visibility
    const visibility =
      (fm["visibility"] as string) ?? this.settings.defaultVisibility;
    if (visibility && visibility !== "public") {
      props["visibility"] = [visibility];
    }

    // New posts default to draft. An update without post-status leaves the
    // status alone, so it cannot turn a live post back into a draft.
    const postStatus =
      (fm["post-status"] as string | undefined) ?? (isUpdate ? undefined : "draft");
    if (postStatus) props["post-status"] = [postStatus];

    // AI disclosure — kebab-case keys (ai-text-level, ai-tools, etc.)
    // with camelCase fallback for backward compatibility.
    // Also support nested `ai` object flattening.
    const aiObj = (fm["ai"] && typeof fm["ai"] === "object")
      ? fm["ai"] as Record<string, unknown>
      : {};
    const aiTextLevel    = fm["ai-text-level"]  ?? fm["aiTextLevel"]    ?? aiObj["textLevel"];
    const aiCodeLevel    = fm["ai-code-level"]  ?? fm["aiCodeLevel"]    ?? aiObj["codeLevel"];
    const aiTools        = fm["ai-tools"]       ?? fm["aiTools"]        ?? aiObj["aiTools"]   ?? aiObj["tools"];
    const aiDescription  = fm["ai-description"] ?? fm["aiDescription"]  ?? aiObj["aiDescription"] ?? aiObj["description"];
    if (aiTextLevel    != null) props["ai-text-level"]  = [String(aiTextLevel)];
    if (aiCodeLevel    != null) props["ai-code-level"]  = [String(aiCodeLevel)];
    if (aiTools        != null) props["ai-tools"]       = [String(aiTools)];
    if (aiDescription  != null) props["ai-description"] = [String(aiDescription)];

    // Photos: only use explicitly declared photo frontmatter (with alt text).
    // Inline images uploaded from the body are already embedded in `content`
    // and must NOT be added as `photo` — doing so would make Micropub treat
    // the post as a photo post instead of an article/note.
    const fmPhotos = this.resolvePhotoArray(fm["photo"]);
    if (fmPhotos.length > 0) {
      props["photo"] = fmPhotos;
    }

    // Related posts — resolve [[WikiLink]] wikilinks to published blog URLs
    const relatedRaw = this.resolveArray(fm["related"]);
    if (relatedRaw.length > 0) {
      const relatedUrls = relatedRaw
        .map((ref) => this.resolveWikilinkToUrl(ref, filePath))
        .filter((url): url is string => url !== null);
      if (relatedUrls.length > 0) {
        props["related"] = relatedUrls;
      }
    }

    // Pass through any `mp-*` properties from frontmatter verbatim
    for (const [k, v] of Object.entries(fm)) {
      if (k.startsWith("mp-") && k !== "mp-url" && k !== "mp-syndicate-to") {
        props[k] = this.resolveArray(v);
      }
    }

    return props;
  }

  /**
   * Normalise the `photo` frontmatter field into Micropub photo objects.
   * Handles three formats:
   *   - string URL: "https://..."
   *   - array of strings: ["https://..."]
   *   - array of objects: [{url: "https://...", alt: "..."}]
   */
  private resolvePhotoArray(
    value: unknown,
  ): Array<{ value: string; alt?: string }> {
    if (!value) return [];
    const items = Array.isArray(value) ? value : [value];
    return items
      .map((item) => {
        if (typeof item === "string") return { value: item };
        if (typeof item === "object" && item !== null) {
          const obj = item as Record<string, unknown>;
          const url = String(obj["url"] ?? obj["value"] ?? "");
          if (!url) return null;
          return obj["alt"]
            ? { value: url, alt: String(obj["alt"]) }
            : { value: url };
        }
        return null;
      })
      .filter((x): x is { value: string; alt?: string } => x !== null);
  }

  // ── Garden tag extraction ────────────────────────────────────────────────

  /**
   * Find the first #garden/<stage> tag and return the stage name.
   * Supports both "garden/plant" (Obsidian array) and "#garden/plant" (inline).
   */
  private extractGardenStage(tags: string[]): GardenStage | undefined {
    for (const tag of tags) {
      const clean = tag.replace(/^#/, "");
      if (clean.startsWith(GARDEN_TAG_PREFIX)) {
        const stage = clean.slice(GARDEN_TAG_PREFIX.length) as GardenStage;
        const valid: GardenStage[] = [
          "plant", "cultivate", "evergreen", "question", "repot", "revitalize", "revisit",
        ];
        if (valid.includes(stage)) return stage;
      }
    }
    return undefined;
  }

  // ── Image processing ─────────────────────────────────────────────────────

  /**
   * Find all `![[local-image.png]]`, `![[image.png|300]]` or
   * `![alt](relative/path.jpg)` in the body, upload them to the media endpoint,
   * and replace the references with remote URLs. Obsidian's display size is
   * dropped, since Markdown has no equivalent.
   * Images that are missing or fail to upload are listed in `failed`. Missing
   * ones, in any Markdown or HTML syntax, are found before the first upload.
   */
  private async processImages(
    body: string,
    sourcePath: string,
    restore: (s: string) => string,
  ): Promise<{ content: string; uploadedUrls: string[]; failed: string[] }> {
    // Wiki-style embeds: ![[filename.ext]], ![[filename.ext#anchor|alt|300x200]]
    // or markdown images: ![alt](path "title"), ![alt](<path>)
    const ext = "\\.(?:png|jpe?g|gif|webp|svg|avif|bmp)";
    const pattern = new RegExp(
      `(?<!\\\\)!\\[\\[([^\\]|#\\n]+${ext})(?:#[^\\]|]*)?((?:\\\\?\\|[^\\]|]*)*)\\]\\]` +
      `|(?<!\\\\)!\\[((?:[^\\[\\]]|\\[[^\\[\\]]*\\])*)\\]\\([ \\t]*(?:<([^>\\n]+${ext})>|((?:[^()<>\\n]|\\([^()\\n]*\\))+?${ext}))` +
      `([ \\t]+(?:"(?:[^"\\\\\\n]|\\\\.)*"|'[^'\\n]*'|\\([^()\\n]*\\)))?[ \\t]*\\)`,
      "gi",
    );

    const images = [...body.matchAll(pattern)].flatMap((match) => {
      const [whole, wikiPath, wikiParts, mdAlt, mdAngled, mdPlain, title] = match;
      const isWiki = wikiPath !== undefined;
      const path = (wikiPath ?? mdAngled ?? mdPlain).trim();
      if (!isWiki && isRemote(path)) return [];
      const size = /^\s*\d+(?:x\d+)?\s*$/;
      const alt = isWiki
        ? wikiParts
            .split(/\\?\|/) // in a table the separator is written \|
            .slice(1)
            .filter((part) => !size.test(part))
            .join(" ")
            .trim()
        : mdAlt.replace(/(?:^|\\?\|)\s*\d+(?:x\d+)?\s*$/, "").trim();
      return [{
        path,
        file: this.findLocalFile(path, sourcePath, !isWiki),
        alt: alt || (isWiki ? path : ""),
        title: title ?? "",
        start: match.index ?? 0,
        end: (match.index ?? 0) + whole.length,
      }];
    });
    const replaceImages = (urlFor: (file: TFile) => string) => {
      let content = "";
      let last = 0;
      for (const { file, alt, title, start, end } of images) {
        if (!file) continue;
        content += `${body.slice(last, start)}![${alt}](${urlFor(file)}${title})`;
        last = end;
      }
      return content + body.slice(last);
    };

    // Look for missing images before anything leaves the vault
    const missing = new Set([
      ...images.filter(({ file }) => !file).map(({ path }) => path),
      ...findLocalImages(restore(replaceImages(() => "https://uploaded.invalid/"))),
    ]);
    if (missing.size > 0) {
      return { content: body, uploadedUrls: [], failed: [...missing] };
    }

    const urls = new Map<string, string>();
    for (const { file, path } of images) {
      if (!file || urls.has(file.path)) continue;
      try {
        const buffer = await this.app.vault.readBinary(file);
        const mimeType = this.guessMimeType(file.extension);
        urls.set(
          file.path,
          await this.client.uploadMedia(buffer, file.name, mimeType),
        );
      } catch (err) {
        console.warn(`[micropub] Failed to upload ${path}:`, err);
        return { content: body, uploadedUrls: [...urls.values()], failed: [path] };
      }
    }

    return {
      content: replaceImages((file) => urls.get(file.path)!),
      uploadedUrls: [...urls.values()],
      failed: [],
    };
  }

  private findLocalFile(
    path: string,
    sourcePath: string,
    urlEncoded: boolean,
  ): TFile | undefined {
    let linkPath = path;
    if (urlEncoded) {
      try {
        linkPath = decodeURIComponent(path);
      } catch {
        // A literal % in the file name — use the path as written
      }
    }
    // Resolves relative paths and duplicate names the way Obsidian does
    return (
      this.app.metadataCache.getFirstLinkpathDest(linkPath, sourcePath) ??
      this.app.vault.getFiles().find(
        (f) => f.name === linkPath || f.path === linkPath,
      )
    );
  }

  // ── Frontmatter helpers ──────────────────────────────────────────────────

  private parseFrontmatter(raw: string): {
    frontmatter: Record<string, unknown>;
    body: string;
  } {
    const fmMatch = raw.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n([\s\S]*)$/);
    if (!fmMatch) return { frontmatter: {}, body: raw };

    let frontmatter: Record<string, unknown> = {};
    try {
      frontmatter = (parseYaml(fmMatch[1]) ?? {}) as Record<string, unknown>;
    } catch {
      // Malformed frontmatter — treat as empty
    }

    return { frontmatter, body: fmMatch[2] };
  }

  private async writeUrlToNote(
    file: TFile,
    originalContent: string,
    url: string,
    syndicateToOverride?: string[],
  ): Promise<void> {
    // Build all fields to write back after a successful publish
    const now = new Date();
    const publishedDate = [
      now.getFullYear(),
      String(now.getMonth() + 1).padStart(2, "0"),
      String(now.getDate()).padStart(2, "0"),
    ].join("-") +
      "T" +
      String(now.getHours()).padStart(2, "0") +
      ":" +
      String(now.getMinutes()).padStart(2, "0") +
      ":" +
      String(now.getSeconds()).padStart(2, "0");

    const { frontmatter: fm } = this.parseFrontmatter(originalContent);
    const wasDraft = fm["post-status"] !== "published";

    const fields: Array<[string, string]> = [
      ["mp-url", `"${url}"`],
      ["published", publishedDate],
    ];
    if (!wasDraft) {
      fields.push(["post-status", "published"]);
    }

    // Record the syndication targets used so future publishes know what was sent
    if (syndicateToOverride !== undefined) {
      fields.push(["mp-syndicate-to", `[${syndicateToOverride.join(", ")}]`]);
    }

    if (this.settings.siteUrl) {
      try {
        const hostname = new URL(this.settings.siteUrl).hostname.replace(/^www\./, "");
        fields.push(["medium", `"[[${hostname}]]"`]);
      } catch {
        // ignore malformed siteUrl
      }
    }

    // Stamp evergreen-since on first promotion to the evergreen garden stage.
    {
      if (!fm["evergreen-since"]) {
        const rawTags = [
          ...this.resolveArray(fm["tags"]),
          ...this.resolveArray(fm["category"]),
        ];
        const stage =
          (fm["gardenStage"] as string | undefined) ??
          this.extractGardenStage(rawTags);
        if (stage === "evergreen") {
          fields.push(["evergreen-since", publishedDate]);
        }
      }
    }

    const fmMatch = originalContent.match(
      /^(---\r?\n[\s\S]*?\r?\n---\r?\n)([\s\S]*)$/,
    );

    if (!fmMatch) {
      // No existing frontmatter — prepend all fields
      const lines = fields.map(([k, v]) => `${k}: ${v}`).join("\n");
      await this.app.vault.modify(file, `---\n${lines}\n---\n` + originalContent);
      return;
    }

    let fmBlock = fmMatch[1];
    const body = fmMatch[2];

    for (const [key, value] of fields) {
      fmBlock = this.setFrontmatterField(fmBlock, key, value);
    }

    await this.app.vault.modify(file, fmBlock + body);
  }

  /**
   * Write mp-syndicate-to to frontmatter without touching other fields.
   * Used when publish succeeds but returns no URL (e.g. update responses).
   */
  private async writeSyndicateToNote(
    file: TFile,
    originalContent: string,
    syndicateTo: string[],
  ): Promise<void> {
    const fmMatch = originalContent.match(
      /^(---\r?\n[\s\S]*?\r?\n---\r?\n)([\s\S]*)$/,
    );
    const value = `[${syndicateTo.join(", ")}]`;

    if (!fmMatch) {
      await this.app.vault.modify(
        file,
        `---\nmp-syndicate-to: ${value}\n---\n` + originalContent,
      );
      return;
    }

    const fmBlock = this.setFrontmatterField(fmMatch[1], "mp-syndicate-to", value);
    await this.app.vault.modify(file, fmBlock + fmMatch[2]);
  }

  /**
   * Replace the value of an existing frontmatter field, or insert it before
   * the closing `---` if the field is not yet present.
   */
  private setFrontmatterField(fmBlock: string, key: string, value: string): string {
    const lineRegex = new RegExp(`^${key}:.*$`, "m");
    if (lineRegex.test(fmBlock)) {
      return fmBlock.replace(lineRegex, `${key}: ${value}`);
    }
    // Insert before closing ---
    return fmBlock.replace(/(\r?\n---\r?\n)$/, `\n${key}: ${value}$1`);
  }

  // ── Wikilink resolution ──────────────────────────────────────────────────

  /**
   * Replace Obsidian [[WikiLinks]] in body text with Markdown hyperlinks.
   * Uses mp-url from the linked note's frontmatter. Falls back to plain
   * display text if the note is not found or not yet published.
   * Image embeds (![[...]]) are left untouched via negative lookbehind.
   */
  private resolveWikilinks(body: string, sourcePath: string): string {
    return body.replace(
      /(?<!!)\[\[([^\]|#]+)(#[^\]|]*)?\|?([^\]]*)\]\]/g,
      (_match, noteName: string, anchor: string | undefined, alias: string) => {
        const cleanName = noteName.trim();
        const displayText =
          alias?.trim() || cleanName.split("/").pop() || cleanName;
        const url = this.resolveWikilinkToUrl(`[[${cleanName}]]`, sourcePath);
        if (!url) return displayText;
        const anchorSuffix = anchor
          ? anchor.toLowerCase().replace(/\s+/g, "-")
          : "";
        return `[${displayText}](${url}${anchorSuffix})`;
      },
    );
  }

  /**
   * Resolve a single [[WikiLink]] or plain URL string to a published mp-url.
   * Returns null if the note is not found or has no mp-url.
   */
  private resolveWikilinkToUrl(
    ref: string,
    sourcePath: string,
  ): string | null {
    if (ref.startsWith("http")) return ref;
    const m = ref.match(/^\[\[([^\]|#]+)(?:#[^\]|]*)?\|?[^\]]*\]\]$/);
    if (!m) return null;
    const file = this.app.metadataCache.getFirstLinkpathDest(
      m[1].trim(),
      sourcePath,
    );
    if (!file) return null;
    return (
      (this.app.metadataCache.getFileCache(file)?.frontmatter?.[
        "mp-url"
      ] as string | undefined) ?? null
    );
  }

  private resolveArray(value: unknown): string[] {
    if (!value) return [];
    if (Array.isArray(value)) return value.map(String);
    return [String(value)];
  }

  private guessMimeType(ext: string): string {
    const map: Record<string, string> = {
      png: "image/png",
      jpg: "image/jpeg",
      jpeg: "image/jpeg",
      gif: "image/gif",
      webp: "image/webp",
      svg: "image/svg+xml",
      avif: "image/avif",
      bmp: "image/bmp",
    };
    return map[ext.toLowerCase()] ?? "application/octet-stream";
  }
}
