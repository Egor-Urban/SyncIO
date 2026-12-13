// ./plugin/esbuild.config.mjs

import { readFileSync } from "node:fs";
import { build, context } from "esbuild";

const is_production = process.argv[2] === "production";
const build_options = {
  entryPoints: [
    "plugin/src/main.ts",
  ],
  outfile: "main.js",
  bundle: true,
  format: "cjs",
  target: "es2020",
  loader: {
    ".svg": "text",
  },
  external: [
    "obsidian",
  ],
  sourcemap: is_production ? false : "inline",
};

if (is_production) {
  const license = readFileSync(new URL("../LICENSE", import.meta.url), "utf8").trimEnd();
  const notices = readFileSync(new URL("../THIRD_PARTY_NOTICES", import.meta.url), "utf8").trimEnd();
  await build({
    ...build_options,
    banner: { js: `/*!\n${license}\n\n${notices}\n*/` },
  });
} else {
  const build_context = await context(build_options);
  await build_context.watch();
}
