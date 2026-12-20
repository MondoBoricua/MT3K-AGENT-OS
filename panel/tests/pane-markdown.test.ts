import assert from "node:assert/strict";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { paneMarkdown, unwrapPaneMessage } from "../src/lib/pane-markdown.ts";

const render = (text: string) => renderToStaticMarkup(createElement("div", null, paneMarkdown(text, () => {})));

test("renders supported markdown as React nodes", () => {
  const html = render("# Título\n**negrita** *cursiva* `code`\n- uno\n- dos\n2. ítem\n[Web](https://example.org)\n```sh\necho hola\n```");
  for (const fragment of ["<h1", "<strong>negrita", "<em>cursiva", "<code", "<ul", "<ol start=\"2\"", "https://example.org", 'rel="noopener noreferrer"', 'title="https://example.org"', "echo hola", "copiar"]) {
    assert.ok(html.includes(fragment), fragment);
  }
});

test("HTML and unsafe links stay plain text; incomplete fences stay literal", () => {
  const html = render("<img src=x onerror=alert(1)> [mal](javascript:alert%281%29)\n```js\n<img>");
  assert.match(html, /&lt;img/);
  assert.match(html, /\[mal\]\(javascript:/);
  assert.doesNotMatch(html, /<img|href=|<pre/);
  assert.match(html, /```js/);
});

test("unwraps complete harness wrappers only", () => {
  assert.deepEqual(unwrapPaneMessage('<pasted_content id="abc">hola</pasted_content>', true), { text: "hola", pasted: true });
  assert.equal(unwrapPaneMessage('antes <system-reminder>interno</system-reminder> después', true).text, "antes  después");
  assert.equal(unwrapPaneMessage("<system-reminder>interno</system-reminder>", false).text, "<system-reminder>interno</system-reminder>");
  for (const text of ['<pasted_content id="abc">hola', '<system-reminder>incompleto', '<pasted_content id="a">a</pasted_content> <pasted_content id="b">b</pasted_content>']) {
    assert.deepEqual(unwrapPaneMessage(text, true), { text, pasted: false });
  }
});
