import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { modelNotAllowedMessage } from "../src/messages.js";

const DEEPSEEK = "deepseek/deepseek-v4.1-flash-1017";
const WAY_OUT = "Your client is pointed at dl: start it without dl, or pick a model dl serves.";

describe("modelNotAllowedMessage", () => {
  it("names what the key serves and the asked model, then the way out", () => {
    assert.equal(
      modelNotAllowedMessage("gpt-6.2-astra", [DEEPSEEK]),
      `This key serves ${DEEPSEEK} only, and it can't serve "gpt-6.2-astra". ${WAY_OUT}`,
    );
  });

  it("caps and strips the asked id, and reads a missing one as that model", () => {
    const message = modelNotAllowedMessage(`\u0000 ${"x".repeat(300)}`, [DEEPSEEK]);
    assert.match(message, /"x{64}"/);
    assert.doesNotMatch(message, /[\u0000-\u001f\u007f]/);
    assert.match(modelNotAllowedMessage(undefined, [DEEPSEEK]), /can't serve that model\./);
    assert.match(modelNotAllowedMessage("", [DEEPSEEK]), /can't serve that model\./);
  });

  it("says so when the key has no model at all", () => {
    assert.equal(
      modelNotAllowedMessage("gpt-6.2-astra", []),
      `This key can't serve "gpt-6.2-astra", and it has no model available right now. ${WAY_OUT}`,
    );
  });
});
