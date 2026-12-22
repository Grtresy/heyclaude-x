// Render the supplied vectors at each pixel size. Run from desktop via make-icon.sh.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { chromium } from "playwright-core";

const dir = process.argv[2];
const catalog = join(dir, "Icons.xcassets");
const appIcon = join(catalog, "Icon.appiconset");
const iconset = join(dir, "icon.iconset");
mkdirSync(appIcon, { recursive: true });
mkdirSync(iconset);
const info = { author: "xcode", version: 1 };
const images = [];
const art = readFileSync("packaging/brand/hcx-app-icon-1024.svg", "utf8");
const small = readFileSync("packaging/brand/hcx-mark-small.svg", "utf8");
// Keep the original background, framing and cream stroke. Only the two small paths change.
const paths = small.match(/<path\b[^>]*\/>/g);
if (paths?.length !== 2) throw Error("Expected two small mark paths");
const smallArt = art.replace(/(<svg x="252"[^>]*>)[\s\S]*?<\/svg>/,
  (_, frame) => frame + paths.join("").replaceAll("#b35231", "#fbf3ea") + "</svg>");
if (smallArt === art) throw Error("Missing nested application mark");
const browser = await chromium.launch({ headless: true, executablePath: process.env.HCX_CHROMIUM || undefined });
try {
  const page = await browser.newPage();
  const frames = new Map();
  for (const size of [16, 32, 128, 256, 512]) for (const scale of [1, 2]) {
    const px = size * scale;
    const filename = `icon_${size}x${size}${scale === 2 ? "@2x" : ""}.png`;
    if (!frames.has(px)) {
      const png = await page.evaluate(async ({ svg, px }) => {
        const image = new Image();
        image.src = "data:image/svg+xml;charset=utf-8," + encodeURIComponent(svg);
        await image.decode();
        const canvas = document.createElement("canvas");
        canvas.width = canvas.height = px;
        canvas.getContext("2d").drawImage(image, 0, 0, px, px);
        return canvas.toDataURL().split(",")[1];
      }, { svg: px <= 32 ? smallArt : art, px });
      frames.set(px, Buffer.from(png, "base64"));
    }
    for (const target of [appIcon, iconset]) writeFileSync(join(target, filename), frames.get(px));
    images.push({ filename, idiom: "mac", size: `${size}x${size}`, scale: scale + "x" });
  }
} finally { await browser.close(); }
writeFileSync(join(catalog, "Contents.json"), JSON.stringify({ info }));
writeFileSync(join(appIcon, "Contents.json"), JSON.stringify({ info, images }));
