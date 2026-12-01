import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { toChatRequest } from "../src/anthropic.js";
import { inlineAnthropicPdfs, inlineResponsesPdfs, pdfText } from "../src/pdf-text.js";
import { toChatRequest as responsesToChat } from "../src/responses.js";

/** A one-page PDF with `line` on it, built by hand (offsets and all). */
export function onePagePdf(line: string): string {
  const stream = `BT /F1 18 Tf 72 720 Td (${line}) Tj ET`;
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>",
    `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`,
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
  ];
  let out = "%PDF-1.4\n";
  const offsets: number[] = [];
  objects.forEach((body, index) => {
    offsets.push(out.length);
    out += `${index + 1} 0 obj\n${body}\nendobj\n`;
  });
  const xref = out.length;
  out += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets.map((offset) => `${String(offset).padStart(10, "0")} 00000 n \n`).join("")}`;
  out += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return btoa(out);
}

describe("PDFs as text", () => {
  it("reads a PDF's text, page by page", async () => {
    const text = await pdfText(onePagePdf("Quarterly plan for the zebra project"));
    assert.ok(text?.includes("--- page 1 ---"));
    assert.ok(text?.includes("Quarterly plan for the zebra project"));
  });

  it("gives undefined for something that isn't a PDF", async () => {
    assert.equal(await pdfText(btoa("not a pdf at all")), undefined);
  });

  it("swaps Anthropic PDF documents (tool results included) for text documents the translator passes", async () => {
    const doc = (line: string) => ({ type: "document", title: "plan.pdf", source: { type: "base64", media_type: "application/pdf", data: onePagePdf(line) } });
    const request = {
      messages: [
        { role: "user", content: [doc("alpha page"), { type: "text", text: "summarise" }] },
        { role: "assistant", content: [{ type: "tool_use", id: "t1", name: "Read", input: { file_path: "b.pdf" } }] },
        { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: [doc("bravo page")] }] },
      ],
    };
    await inlineAnthropicPdfs(request);
    const out = toChatRequest(request, { model: "m", vision: true });
    assert.ok(out.ok);
    const all = JSON.stringify(out.body.messages);
    assert.ok(all.includes("[Document: plan.pdf]"));
    assert.ok(all.includes("alpha page"));
    assert.ok(all.includes("bravo page"));
    assert.ok(!all.includes("can't read documents"));
  });

  it("leaves a PDF it can't read for the translator's note", async () => {
    const request = { messages: [{ role: "user", content: [{ type: "document", source: { type: "base64", media_type: "application/pdf", data: btoa("%PDF-1.4 broken") } }] }] };
    await inlineAnthropicPdfs(request);
    const out = toChatRequest(request, { model: "m", vision: false });
    assert.ok(out.ok);
    assert.ok(JSON.stringify(out.body.messages).includes("can't read documents"));
  });

  it("swaps Responses PDF input_files (data URLs) for input_text", async () => {
    const request = {
      model: "deepseek/deepseek-v4.1-flash-1017",
      input: [{ type: "message", role: "user", content: [{ type: "input_file", filename: "spec.pdf", file_data: `data:application/pdf;base64,${onePagePdf("charlie page")}` }, { type: "input_text", text: "what is it?" }] }],
    };
    await inlineResponsesPdfs(request);
    const out = responsesToChat(request, { vision: true });
    assert.ok(out.ok);
    const all = JSON.stringify(out.body.messages);
    assert.ok(all.includes("[Document: spec.pdf]"));
    assert.ok(all.includes("charlie page"));
  });
});
