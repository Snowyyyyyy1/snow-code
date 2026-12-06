/** A renderer-neutral SVG tree. Keys stay stable across frames so a DOM host can patch in place. */
export interface SceneNode {
  readonly key: string;
  readonly tag: "g" | "path" | "circle" | "ellipse" | "rect" | "defs" | "linearGradient" | "stop";
  readonly attrs: Readonly<Record<string, string | number>>;
  readonly children?: ReadonlyArray<SceneNode>;
}

/** Scenes are drawn in a 100 × 100 view box. */
export const VIEW_BOX = 100;

const escape = (value: string | number) =>
  String(value).replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;");

function nodeToSvg(node: SceneNode): string {
  const attrs = Object.entries(node.attrs)
    .map(([name, value]) => ` ${name}="${escape(value)}"`)
    .join("");
  const children = node.children?.map(nodeToSvg).join("") ?? "";
  return `<${node.tag}${attrs}${children ? `>${children}</${node.tag}>` : "/>"}`;
}

/** The scene as standalone SVG markup, sized to `size` pixels. */
export function sceneToSvg(nodes: ReadonlyArray<SceneNode>, size: number): string {
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${VIEW_BOX} ${VIEW_BOX}" width="${size}" height="${size}">${nodes.map(nodeToSvg).join("")}</svg>`;
}
