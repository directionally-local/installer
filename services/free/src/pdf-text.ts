/**
 * PDFs a coding agent attaches, as text. Neither DeepSeek nor Kimi reads a PDF over chat
 * completions, so before translation a base64 PDF (an Anthropic `document` block, a Responses
 * `input_file`) is swapped for its text. A PDF that can't be read (scanned pages, encrypted,
 * broken) is left as it was, and the translators put their "can't read" note in its place.
 */

type Json = Record<string, unknown>;
const isObject = (value: unknown): value is Json => typeof value === "object" && value !== null && !Array.isArray(value);
const str = (value: unknown): string | undefined => (typeof value === "string" ? value : undefined);

/** The most text one PDF gives the model (about 100K tokens); the rest is cut with a note. */
export const MAX_PDF_CHARS = 400_000;
/** PDFs read per request, at most: the rest keep the note. */
const MAX_PDFS = 8;

/** Text by the PDF's base64, so a conversation that sends the same PDF every turn reads it once per isolate. */
const cache = new Map<string, string | null>();
const CACHE_SIZE = 32;

/** The PDF's text (pages joined, cut at MAX_PDF_CHARS), or undefined when it has none or can't be read. */
export async function pdfText(base64: string): Promise<string | undefined> {
  const key = await digest(base64);
  if (cache.has(key)) return cache.get(key) ?? undefined;
  let text: string | null = null;
  try {
    const bytes = Uint8Array.from(atob(base64.replace(/\s+/g, "")), (char) => char.charCodeAt(0));
    const { extractText, getDocumentProxy } = await import("unpdf");
    const pdf = await getDocumentProxy(bytes);
    const result = await extractText(pdf, { mergePages: false });
    const pages = (result.text as string[]).map((page, index) => `--- page ${index + 1} ---\n${page.trim()}`);
    const joined = pages.join("\n\n").trim();
    const hasText = (result.text as string[]).some((page) => page.trim().length > 0);
    if (hasText) {
      text = joined.length > MAX_PDF_CHARS ? `${joined.slice(0, MAX_PDF_CHARS)}\n\n[The PDF goes on (${result.totalPages} pages in all); the rest was cut to fit.]` : joined;
    }
  } catch {
    text = null;
  }
  if (cache.size >= CACHE_SIZE) cache.delete(cache.keys().next().value as string);
  cache.set(key, text);
  return text ?? undefined;
}

async function digest(value: string): Promise<string> {
  const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return [...new Uint8Array(hash)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

/** The base64 of a data URL or bare base64 that holds a PDF, else undefined. */
function pdfBase64(data: string | undefined, mediaType?: string, filename?: string): string | undefined {
  if (!data) return undefined;
  const url = /^data:([^;,]+)(?:;[^,]*)?;base64,(.*)$/s.exec(data);
  if (url) return url[1] === "application/pdf" ? url[2] : undefined;
  const isPdf = mediaType === "application/pdf" || (filename ?? "").toLowerCase().endsWith(".pdf") || data.startsWith("JVBERi0");
  return isPdf ? data : undefined;
}

/** Each part of an Anthropic content list (tool results' nested content included), in place. */
async function anthropicBlocks(blocks: unknown[], budget: { left: number }): Promise<void> {
  for (const [index, block] of blocks.entries()) {
    if (!isObject(block)) continue;
    if (block.type === "tool_result" && Array.isArray(block.content)) {
      await anthropicBlocks(block.content, budget);
      continue;
    }
    if (block.type !== "document" || !isObject(block.source) || block.source.type !== "base64") continue;
    const base64 = pdfBase64(str(block.source.data), str(block.source.media_type) ?? "application/pdf");
    if (!base64 || budget.left <= 0) continue;
    budget.left -= 1;
    const text = await pdfText(base64);
    if (text) blocks[index] = { type: "document", ...(str(block.title) ? { title: block.title } : {}), source: { type: "text", media_type: "text/plain", data: text } };
  }
}

/** An Anthropic Messages request's base64 PDFs as text documents, in place. */
export async function inlineAnthropicPdfs(request: Json): Promise<void> {
  if (!Array.isArray(request.messages)) return;
  const budget = { left: MAX_PDFS };
  for (const message of request.messages) {
    if (isObject(message) && Array.isArray(message.content)) await anthropicBlocks(message.content, budget);
  }
}

/** A list of Responses content parts, in place: a PDF input_file becomes input_text. */
async function responsesParts(parts: unknown[], budget: { left: number }): Promise<void> {
  for (const [index, part] of parts.entries()) {
    if (!isObject(part) || part.type !== "input_file") continue;
    const filename = str(part.filename);
    const base64 = pdfBase64(str(part.file_data), undefined, filename);
    if (!base64 || budget.left <= 0) continue;
    budget.left -= 1;
    const text = await pdfText(base64);
    if (text) parts[index] = { type: "input_text", text: filename ? `[Document: ${filename}]\n${text}` : text };
  }
}

/** A Responses request's PDF input_files (in messages and tool outputs) as text, in place. */
export async function inlineResponsesPdfs(request: Json): Promise<void> {
  if (!Array.isArray(request.input)) return;
  const budget = { left: MAX_PDFS };
  for (const item of request.input) {
    if (!isObject(item)) continue;
    if (Array.isArray(item.content)) await responsesParts(item.content, budget);
    if (Array.isArray(item.output)) await responsesParts(item.output, budget);
  }
}
