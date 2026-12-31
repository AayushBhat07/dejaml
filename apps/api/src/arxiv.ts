import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { NetGuardError, safeDownload, type SafeDownloadOptions } from "@dejaml/net-guard";
import { MAX_PDF_BYTES } from "@dejaml/paper-intake";

/** arXiv asks programs to use its export site; the main site is only a permitted redirect target. */
const ARXIV = "https://export.arxiv.org";
const ALLOWED_HOSTS = ["export.arxiv.org", "arxiv.org"];
const LINK_HOSTS = new Set(["arxiv.org", "www.arxiv.org", "export.arxiv.org"]);
const NEW_ID = /^\d{4}\.\d{4,5}(?:v[1-9]\d{0,2})?$/u;
const OLD_ID = /^[a-z-]{2,20}(?:\.[A-Z]{2})?\/\d{7}(?:v[1-9]\d{0,2})?$/u;
const MAX_TITLE_CHARS = 300;

export class ArxivError extends Error {
  constructor(
    readonly code: "not_found" | "too_large" | "unavailable",
    message: string,
  ) {
    super(message);
    this.name = "ArxivError";
  }
}

export type ArxivPaper = {
  /** With its version when arXiv named one, so the record says exactly which PDF was studied. */
  id: string;
  title: string | null;
  fileName: string;
  data: Uint8Array;
};

export type ArxivFetcher = (id: string, signal?: AbortSignal) => Promise<ArxivPaper>;

/**
 * The arXiv ID in a link (`arxiv.org/abs/…`, `/pdf/…`, `/html/…`), an
 * `arXiv:…` reference or a bare ID; null for anything else. Only this ID ever
 * reaches a request: the typed link itself is never fetched.
 */
export function parseArxivId(input: string): string | null {
  const text = input.trim();
  if (text.length > 300) return null;
  let candidate = text.replace(/^arxiv:\s*/iu, "");
  if (/^(?:https?:\/\/)?(?:[a-z]+\.)?arxiv\.org\//iu.test(text)) {
    let url: URL;
    try {
      url = new URL(/^https?:/iu.test(text) ? text : `https://${text}`);
    } catch {
      return null;
    }
    if (!LINK_HOSTS.has(url.hostname)) return null;
    const path = /^\/(?:abs|pdf|html)\/(.+?)(?:\.pdf)?\/?$/u.exec(url.pathname)?.[1];
    if (!path) return null;
    candidate = path;
  }
  return NEW_ID.test(candidate) || OLD_ID.test(candidate) ? candidate : null;
}

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"' };

function decode(html: string): string {
  return html.replace(/&(?:(amp|lt|gt|quot)|#(\d{1,6})|#x([\da-f]{1,5}));/giu, (whole, name?: string, decimal?: string, hex?: string) => {
    if (name) return ENTITIES[name.toLowerCase()]!;
    const code = decimal ? Number(decimal) : Number.parseInt(hex!, 16);
    return code >= 32 && code <= 0x10ffff && !(code >= 0xd800 && code <= 0xdfff) ? String.fromCodePoint(code) : whole;
  });
}

/** The title and versioned ID from the paper's abstract page; null when the page is not about that paper. */
export function readAbstractPage(html: string, requested: string): { id: string; title: string } | null {
  const meta = (name: string): string | null => new RegExp(`<meta name="${name}" content="([^"]*)"`, "u").exec(html)?.[1] ?? null;
  const base = requested.replace(/v\d+$/u, "");
  const title = decode(meta("citation_title") ?? "")
    .replace(/\s+/gu, " ")
    .trim();
  if (!title || meta("citation_arxiv_id")?.replace(/v\d+$/u, "") !== base) return null;
  // The submission history shows the version this page is about in bold.
  const version = /<strong>\[(v\d{1,3})\]<\/strong>/u.exec(html)?.[1];
  return { id: requested === base && version ? `${base}${version}` : requested, title: title.slice(0, MAX_TITLE_CHARS) };
}

/** The authors and first year in the paper's abstract page, for the gallery's index. */
export function readAbstractCredits(html: string): { authors: string[]; year: number | null } {
  const authors = [...html.matchAll(/<meta name="citation_author" content="([^"]*)"/gu)].map((match) => {
    const [last, first] = decode(match[1]!).split(/,\s*/u);
    return [first, last].filter(Boolean).join(" ").replace(/\s+/gu, " ").trim();
  });
  const year = /<meta name="citation_date" content="(\d{4})/u.exec(html)?.[1];
  return { authors: authors.filter(Boolean), year: year ? Number(year) : null };
}

/** A paper's title, authors and year from its arXiv abstract page; null when arXiv cannot be read. */
export async function fetchArxivCredits(id: string): Promise<{ title: string; authors: string[]; year: number | null } | null> {
  const folder = await mkdtemp(join(tmpdir(), "dejaml-arxiv-"));
  try {
    const html = (await download({}, folder, `${ARXIV}/abs/${id}`, "abstract.html", 2 * 1024 * 1024, 8_000)).toString("utf8");
    const page = readAbstractPage(html, id);
    return page && { title: page.title, ...readAbstractCredits(html) };
  } catch {
    return null;
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
}

type Seams = Pick<SafeDownloadOptions, "transport" | "resolver" | "addressPolicy">;

async function download(
  options: Seams & { signal?: AbortSignal },
  folder: string,
  url: string,
  name: string,
  maxBytes: number,
  timeoutMs: number,
): Promise<Buffer> {
  const destinationFile = join(folder, name);
  await safeDownload({ ...options, url, destinationFile, policy: { allowedHosts: ALLOWED_HOSTS, maxRedirects: 3, maxBytes, timeoutMs } });
  return readFile(destinationFile);
}

/** Downloads papers from arXiv under the same guarded download as datasets: https, two hosts, size and time limits. */
export function createArxivFetcher(seams: Seams = {}): ArxivFetcher {
  return async (id, signal) => {
    const folder = await mkdtemp(join(tmpdir(), "dejaml-arxiv-"));
    const options = { ...seams, ...(signal ? { signal } : {}) };
    try {
      // The title is a convenience: without it the paper goes by its ID.
      const entry = await download(options, folder, `${ARXIV}/abs/${id}`, "abstract.html", 2 * 1024 * 1024, 8_000)
        .then((body) => readAbstractPage(body.toString("utf8"), id))
        .catch(() => null);
      const exact = entry?.id ?? id;
      const data = await download(options, folder, `${ARXIV}/pdf/${exact}`, "paper.pdf", MAX_PDF_BYTES, 60_000);
      if (!data.subarray(0, 1024).includes("%PDF-")) throw new ArxivError("unavailable", "arXiv did not return a PDF for this paper.");
      return { id: exact, title: entry?.title ?? null, fileName: `arXiv-${exact.replaceAll("/", "-")}.pdf`, data: new Uint8Array(data) };
    } catch (error) {
      if (error instanceof ArxivError) throw error;
      if (error instanceof NetGuardError) {
        if (error.code === "http_error" && /HTTP (?:400|404)$/u.test(error.message))
          throw new ArxivError("not_found", `arXiv has no PDF for ${id}. Check the ID.`);
        if (error.code === "response_too_large") throw new ArxivError("too_large", "This paper is larger than the 20 MB limit.");
      }
      throw new ArxivError("unavailable", "arXiv could not be reached. Try again, or download the PDF and upload it here.");
    } finally {
      await rm(folder, { recursive: true, force: true });
    }
  };
}
