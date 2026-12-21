import assert from "node:assert/strict";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { INSTALL_ID_ENV, installIdPath, readInstallId, withInstallId } from "./install-id.js";

describe("the install script's id (ENG-889)", () => {
  it("lives in XDG_CONFIG_HOME, or HOME/.config when that isn't set", () => {
    assert.equal(installIdPath({ XDG_CONFIG_HOME: "/x/config", HOME: "/home/me" }), join("/x/config", "directionallylocal", "install-id"));
    assert.equal(installIdPath({ HOME: "/home/me" }), join("/home/me", ".config", "directionallylocal", "install-id"));
  });

  it("reads a valid 32-hex id, trimming the newline", async () => {
    const dir = await mkdtemp(join(tmpdir(), "install-id-"));
    const path = join(dir, "install-id");
    const id = "0123456789abcdef0123456789abcdef";
    await writeFile(path, `${id}\n`);
    assert.equal(await readInstallId({}, path), id);
  });

  it("returns undefined for a missing file or a bad shape", async () => {
    const dir = await mkdtemp(join(tmpdir(), "install-id-"));
    assert.equal(await readInstallId({}, join(dir, "missing")), undefined);
    for (const bad of ["a".repeat(31), "A".repeat(32), "/etc/passwd", "a".repeat(33), ""]) {
      const path = join(dir, "install-id");
      await writeFile(path, `${bad}\n`);
      assert.equal(await readInstallId({}, path), undefined, JSON.stringify(bad));
    }
  });

  it("sets DL_INSTALL_ID for plain Autopilot, and removes an old one when there's no id", () => {
    const id = "0123456789abcdef0123456789abcdef";
    assert.deepEqual(withInstallId({ PATH: "/bin" }, id), { PATH: "/bin", [INSTALL_ID_ENV]: id });
    assert.deepEqual(withInstallId({ PATH: "/bin", [INSTALL_ID_ENV]: "old" }, id), { PATH: "/bin", [INSTALL_ID_ENV]: id });
    assert.deepEqual(withInstallId({ PATH: "/bin", [INSTALL_ID_ENV]: "old" }, undefined), { PATH: "/bin" });
  });
});
