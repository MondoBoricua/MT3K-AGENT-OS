import { createElement as h } from "react";

const paths = {
  copy: "M8 8h12v13H8z M16 5V3H4v13h1",
  wrench: "M14 5a6 6 0 0 0-7 7L3 17a2.8 2.8 0 0 0 4 4l6-6a6 6 0 0 0 8-8l-4 4-4-4 4-4z",
  shell: "m4 6 6 6-6 6m9 0h7",
  next: "m9 6 6 6-6 6",
  down: "M12 4v15m-6-6 6 6 6-6",
  check: "m5 12 5 5 9-10",
  cross: "m6 6 12 12M18 6 6 18",
  attach: "m8 14 8-8a3 3 0 0 1 4 4L10 20a5 5 0 0 1-7-7L14 2m2 7-8 8",
  options: "M4 7h7m4 0h5M4 17h3m4 0h9m-9-13v6m-4 4v6",
};

export function ChatIcon({ name }: { name: keyof typeof paths }) {
  return h("svg", { "aria-hidden": true, width: 16, height: 16, viewBox: "0 0 24 24",
    fill: "none", stroke: "currentColor", strokeWidth: 1.75, strokeLinecap: "round", strokeLinejoin: "round" },
    h("path", { d: paths[name] }));
}
