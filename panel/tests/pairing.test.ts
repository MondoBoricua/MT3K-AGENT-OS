import { test } from "node:test";
import assert from "node:assert/strict";
import { defaultDeviceLabel, formatPairCode, looksLikePairCode, looksLikeTypedPairCode, normalizePairCode, pairCodeFromHash, pairingLink, reachableOrigin } from "../src/lib/pairing.ts";

test("a typed code ignores case, dashes and spaces", () => {
  assert.equal(normalizePairCode("abcde-fgh23"), "ABCDEFGH23");
  assert.equal(looksLikePairCode(" abcde fgh23 "), true);
});

test("a master token or a short string is not taken for a pairing code", () => {
  assert.equal(looksLikePairCode("s3cret-token-of-any-length"), false);
  assert.equal(looksLikePairCode("ABCDE"), false);
  assert.equal(looksLikePairCode("ABCDE-FGH10"), false); // 1 and 0 are not in the alphabet
});

test("at the access screen only a code typed in two groups counts; a ten-character token stays a token", () => {
  assert.equal(looksLikeTypedPairCode("abcde-fgh23"), true);
  assert.equal(looksLikeTypedPairCode(" ABCDE FGH23 "), true);
  assert.equal(looksLikeTypedPairCode("abcdefgh23"), false);
  assert.equal(looksLikeTypedPairCode("s3cret-token"), false);
});

test("the pairing link carries the code in the fragment and reads back", () => {
  const link = pairingLink("http://panel.lan:4288/", "ABCDEFGH23");
  assert.equal(link, "http://panel.lan:4288/#pair=ABCDEFGH23");
  assert.equal(pairCodeFromHash(new URL(link).hash), "ABCDEFGH23");
});

test("a malformed fragment yields no code", () => {
  assert.equal(pairCodeFromHash("#pair=%E0%A4%A"), "");
  assert.equal(pairCodeFromHash("#other=ABCDEFGH23"), "");
  assert.equal(pairCodeFromHash(""), "");
});

test("codes are shown in two groups of five", () => {
  assert.equal(formatPairCode("ABCDEFGH23"), "ABCDE-FGH23");
});

test("the default label names the device and the browser", () => {
  assert.equal(defaultDeviceLabel("Mozilla/5.0 (iPhone; CPU iPhone OS 19_0 like Mac OS X) AppleWebKit/605.1.15 Version/19.0 Mobile/15E148 Safari/604.1"), "iPhone · Safari");
  assert.equal(defaultDeviceLabel("Mozilla/5.0 (Linux; Android 16) AppleWebKit/537.36 Chrome/140.0 Mobile Safari/537.36"), "Android · Chrome");
  assert.equal(defaultDeviceLabel("curl/8"), "Dispositivo");
});

test("a link made on the machine itself points at a LAN address, never localhost", () => {
  assert.equal(reachableOrigin("http://localhost:4288", ["http://panel.lan:4288"]), "http://panel.lan:4288");
  assert.equal(reachableOrigin("http://127.0.0.1:4288", []), "http://127.0.0.1:4288");
  assert.equal(reachableOrigin("http://panel.lan:4288", ["http://other.lan:4288"]), "http://panel.lan:4288");
});
