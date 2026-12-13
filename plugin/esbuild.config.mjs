// ./plugin/esbuild.config.mjs

import { build, context } from "esbuild";

const is_production = process.argv[2] === "production";
const build_options = {
  entryPoints: [
    "src/main.ts",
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
  await build(build_options);
} else {
  const build_context = await context(build_options);
  await build_context.watch();
}
