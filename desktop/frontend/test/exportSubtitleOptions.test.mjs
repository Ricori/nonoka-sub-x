import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { createFrontendSsrServer, loadFrontendReact } from "./helpers/viteSsr.mjs";

const root = fileURLToPath(new URL("..", import.meta.url));

test("Aeg and NNK expose the same subtitle choices and keep erase scoped to NNK", async t => {
  const server = await createFrontendSsrServer(t, { root });
  const { SubtitleExportOptions } = await server.ssrLoadModule("/src/export/SubtitleExportOptions.tsx");
  const { React, ReactDOMServer } = await loadFrontendReact(server);
  const choices = [];
  const props = {
    burn: true, onBurnChange: value => choices.push(value), aeg: true,
    canErase: true, eraseMode: "erase", onEraseModeChange() {}, eraseCpu: true,
    missingFonts: ["Fixture Font"],
  };
  const render = overrides => ReactDOMServer.renderToStaticMarkup(React.createElement(SubtitleExportOptions, { ...props, ...overrides }));
  const aeg = render({});
  assert.match(aeg, /aria-pressed="true">带字幕<\/button>/);
  assert.match(aeg, /aria-pressed="false">不带字幕<\/button>/);
  assert.match(aeg, /缺少字体：Fixture Font/);
  assert.doesNotMatch(aeg, /画面原字|CPU 抹除/);
  const clean = render({ burn: false });
  assert.match(clean, /aria-pressed="true">不带字幕<\/button>/);
  assert.doesNotMatch(clean, /缺少字体/);
  assert.match(render({ aeg: false }), /画面原字.*抹除.*CPU 抹除会很慢/);
  const section = SubtitleExportOptions(props);
  const buttons = React.Children.toArray(section.props.children[1].props.children);
  buttons[1].props.onClick();
  buttons[0].props.onClick();
  assert.deepEqual(choices, [false, true]);
});
