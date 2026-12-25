// Draws a setting from its entry in settings.ts: label, one line of help and the control its type needs, kept in step
// both ways. Settings with their own parts (the key, the model, GitHub, per-tool rules) are in index.html and main.ts.

import type { Def, Settings } from "./settings.ts";

const make = <K extends keyof HTMLElementTagNameMap>(tag: K, props: object = {}, ...children: (Node | string)[]) => {
  const node = Object.assign(document.createElement(tag), props);
  node.append(...children);
  return node;
};

/** The setting's row. Its control has the setting's name as its id. */
export function settingRow(config: Settings, def: Def): HTMLElement {
  const { name } = def;
  let control: HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement;
  let show: () => void;
  if (def.kind === "boolean") {
    const box = (control = make("input", { type: "checkbox", className: "switch" }));
    box.setAttribute("role", "switch");
    box.addEventListener("change", () => config.set(name, box.checked));
    show = () => void (box.checked = config.get(name) === true);
  } else if (def.choices || def.pick) {
    const { of = [], unit = "", zero = "" } = def.pick ?? {};
    const text = (n: number) => (n || !zero ? `${n} ${unit}`.trim() : zero) + (n === def.default ? " (default)" : "");
    const options = def.choices ? Object.entries(def.choices) : of.map((n) => [String(n), text(n)] as const);
    const sel = (control = make("select", {}, ...options.map(([v, label]) => new Option(label, v))));
    sel.addEventListener("change", () => config.set(name, sel.value));
    show = () => {
      const v = String(config.get(name));
      // A number set by beep config, or on another device, that isn't one of the usual picks.
      if (![...sel.options].some((o) => o.value === v)) sel.add(new Option(text(Number(v)), v));
      sel.value = v;
    };
  } else {
    const box = (control = def.kind === "text" ? make("textarea", { rows: 3, spellcheck: false, placeholder: def.placeholder ?? "" }) : make("input", { type: "number", inputMode: "decimal", min: String(def.min ?? ""), step: def.integer ? "1" : "0.5" }));
    show = () => void (box.value !== String(config.get(name)) && (box.value = String(config.get(name))));
    box.addEventListener(def.kind === "text" ? "input" : "change", () => {
      try {
        config.set(name, box.value);
      } catch {
        show(); // Not a number, or out of range: back to what it was.
      }
    });
  }
  control.id = name;
  const help = make("p", { className: "hint", id: `${name}-help` }, def.help ?? def.description);
  control.setAttribute("aria-describedby", help.id);
  const words = make("div", { className: "set-text" }, make("label", { htmlFor: name }, def.label), help);
  if (def.more) words.append(make("details", { className: "more" }, make("summary", {}, "Learn more"), make("p", { className: "hint" }, def.more)));
  show();
  config.onChange((changed) => changed === name && show());
  return make("div", { className: `set${def.kind === "text" ? " tall" : ""}` }, words, control);
}
