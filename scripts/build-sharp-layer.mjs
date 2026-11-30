#!/usr/bin/env node
// Builds the linux/arm64 sharp Lambda layer content from pnpm-lock.yaml, on any
// host: sharp ships prebuilt binaries, so this only selects packages. `pnpm
// deploy` (never --legacy, which ignores the lockfile) installs layers/sharp
// with the lockfile's versions and integrity hashes and no install scripts.
// Output: layers/sharp/build/nodejs/node_modules, which layers/sharp/Makefile
// copies during `sam build`. Runs in the deploy workflow's build job, before any
// credentials exist.
import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const build = join(root, "layers/sharp/build");
const staging = join(build, "staging");
const target = join(build, "nodejs/node_modules");

// Without a lockfile `pnpm deploy` only warns and resolves afresh.
if (!existsSync(join(root, "pnpm-lock.yaml"))) {
  console.error("::error::sharp layer: pnpm-lock.yaml is missing");
  process.exit(1);
}

rmSync(build, { recursive: true, force: true });
mkdirSync(build, { recursive: true });
execFileSync(
  "pnpm",
  [
    "--filter=@garageborrow/sharp-layer",
    "deploy",
    "--prod",
    "--ignore-scripts",
    "--os=linux",
    "--cpu=arm64",
    "--libc=glibc",
    // Real directories, no symlinks: the result is zipped into a layer.
    "--config.node-linker=hoisted",
    staging,
  ],
  { cwd: root, stdio: "inherit" },
);

// pnpm's own dot entries (.bin, .pnpm, ...) and the musl binaries, which pnpm
// keeps despite --libc, have no use on Amazon Linux (glibc).
const musl = /[\\/]@img[\\/]sharp-(libvips-)?linuxmusl-/;
const modules = join(staging, "node_modules");
for (const name of readdirSync(modules).filter((n) => !n.startsWith("."))) {
  cpSync(join(modules, name), join(target, name), {
    recursive: true,
    filter: (src) => !musl.test(src),
  });
}
rmSync(staging, { recursive: true, force: true });

// Fail here rather than on the first photo upload: exactly the linux/arm64
// binaries, and nothing for another platform.
const native = readdirSync(join(target, "@img"))
  .filter((n) => n.startsWith("sharp-"))
  .sort();
const expected = ["sharp-libvips-linux-arm64", "sharp-linux-arm64"];
if (native.join() !== expected.join() || !existsSync(join(target, "sharp/package.json"))) {
  console.error(`::error::sharp layer: expected ${expected.join(", ")}, got ${native.join(", ")}`);
  process.exit(1);
}
console.log(`sharp layer ready: ${target}`);
