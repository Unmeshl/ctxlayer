import { mkdir, rm, writeFile, cp } from "node:fs/promises";
import { execSync } from "node:child_process";
import { deflateSync, crc32 } from "node:zlib";
import esbuild from "esbuild";

const out = new URL("../dist/", import.meta.url);

await rm(out, { recursive: true, force: true });
await mkdir(out, { recursive: true });

const common = { bundle: true, target: "chrome120", sourcemap: true, loader: { ".css": "text" } };

await esbuild.build({
  ...common,
  entryPoints: ["src/background/service-worker.ts"],
  outfile: "dist/background.js",
  format: "esm",
});
for (const site of ["claude", "chatgpt", "grok"]) {
  await esbuild.build({
    ...common,
    entryPoints: [`src/content/${site}.ts`],
    outfile: `dist/content-${site}.js`,
    format: "iife",
  });
}
await esbuild.build({ ...common, entryPoints: ["src/popup/popup.ts"], outfile: "dist/popup.js", format: "iife" });
await esbuild.build({ ...common, entryPoints: ["src/options/options.ts"], outfile: "dist/options.js", format: "iife" });

await cp("src/manifest.json", "dist/manifest.json");
await cp("src/ui/ui.css", "dist/ui.css");
await cp("src/popup/popup.html", "dist/popup.html");
await cp("src/options/options.html", "dist/options.html");

for (const size of [16, 32, 48, 128]) {
  await writeFile(new URL(`icon-${size}.png`, out), png(size));
}

let commit = "unknown";
try {
  commit = execSync("git rev-parse HEAD", { encoding: "utf8" }).trim();
} catch {
  commit = "unknown";
}
await writeFile(new URL("build.json", out), JSON.stringify({ commit, version: "0.1.0" }, null, 2));

execSync("rm -f dist/ctxlayer-extension.zip && cd dist && zip -qr ctxlayer-extension.zip .", { stdio: "inherit" });
await mkdir("/opt/cursor/artifacts", { recursive: true });
await cp("dist/ctxlayer-extension.zip", "/opt/cursor/artifacts/ctxlayer-extension.zip");

function png(size) {
  const rows = [];
  for (let y = 0; y < size; y++) {
    const row = Buffer.alloc(size * 4);
    for (let x = 0; x < size; x++) {
      const nx = x / size;
      const ny = y / size;
      const band = (cy) => Math.abs(ny - cy) < 0.06 && nx > 0.18 && nx < 0.82 && Math.abs(nx - 0.5) * 0.35 + cy > ny - 0.02;
      const on = band(0.32) || band(0.5) || band(0.68);
      const i = x * 4;
      if (on) {
        row[i] = 0x25;
        row[i + 1] = 0x4f;
        row[i + 2] = 0x3d;
        row[i + 3] = 255;
      }
    }
    rows.push(Buffer.concat([Buffer.from([0]), row]));
  }
  const raw = Buffer.concat(rows);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk("IHDR", ihdr),
    chunk("IDAT", deflateSync(raw)),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

function chunk(type, data) {
  const name = Buffer.from(type);
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([name, data])) >>> 0);
  return Buffer.concat([len, name, data, crc]);
}
