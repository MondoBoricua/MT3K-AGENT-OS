import assert from "node:assert/strict";
import test from "node:test";
import qrcode from "qrcode-generator";
import { pairingLink } from "../src/lib/pairing.ts";
import { pairingQr } from "../src/lib/pairing-qr.ts";

test("draws the QR modules for the complete pairing link, including the fragment", () => {
  const link = pairingLink("http://192.0.2.1:4299", "ABCDE23456");
  const reference = qrcode(0, "M");
  reference.addData("http://192.0.2.1:4299/#pair=ABCDE23456");
  reference.make();
  const { size, path } = pairingQr(link);
  assert.equal(size, reference.getModuleCount() + 8);
  const modules = new Set(path.match(/M[^z]+z/g));
  for (let row = 4; row < size - 4; row++) {
    for (let col = 4; col < size - 4; col++) {
      assert.equal(modules.has(`M${col} ${row}h1v1h-1z`), reference.isDark(row - 4, col - 4));
    }
  }
});
