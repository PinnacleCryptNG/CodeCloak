import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import test from "node:test";
import { addComposeTemplate, addOsMeasurement, composeBlockers, composeLabel, summarizeCompose } from "./rotation";

const D = (c: string) => c.repeat(64);
const compose = (yaml: string, extra: Record<string, unknown> = {}) =>
  JSON.stringify({ name: "dstack-0.5.12", runner: "docker-compose", public_logs: false, allowed_envs: ["MGR_IMAGE"], docker_compose_file: yaml, ...extra });

test("summarizeCompose resolves env defaults and flags unpinned or overridable images", () => {
  const s = summarizeCompose(
    compose(
      [
        "services:",
        "  api:",
        `    image: nearaidev/cloud-api@sha256:${D("a")}`,
        "  mgr:",
        `    image: \${MGR_IMAGE:-nearaidev/compose-manager@sha256:${D("b")}}`,
        "  side:",
        "    image: 'alpine:3.20'",
        "  free:",
        "    image: ${FREE_IMAGE}",
      ].join("\n"),
      { pre_launch_script: "echo hi" },
    ),
  );
  assert.deepEqual(
    s.images.map((i) => [i.resolved, i.pinned, i.overridable]),
    [
      [`nearaidev/cloud-api@sha256:${D("a")}`, true, false],
      [`nearaidev/compose-manager@sha256:${D("b")}`, true, true],
      ["alpine:3.20", false, false],
      ["", false, false],
    ],
  );
  assert.equal(s.preLaunchScript?.text, "echo hi");
  assert.equal(composeLabel(s), "dstack-0.5.12, cloud-api@sha256:aaaaaaaa, compose-manager@sha256:bbbbbbbb");
  assert.deepEqual(composeBlockers(s), ["image not pinned by sha256 digest: alpine:3.20", "image not pinned by sha256 digest: ${FREE_IMAGE}"]);
});

test("composeBlockers rejects public logs and composes without images", () => {
  assert.deepEqual(composeBlockers(summarizeCompose(compose("services: {}", { public_logs: true }))), [
    "no images found in docker_compose_file",
    "public_logs is true",
  ]);
  assert.deepEqual(composeBlockers(summarizeCompose(compose(`services:\n  a:\n    image: x@sha256:${D("c")}\n`))), []);
});

test("edits to measurements.ts land in the right role and still load", async () => {
  const file = path.resolve(__dirname, "../lib/near-ai/measurements.ts");
  const os = { mrTd: D("1").slice(0, 96).padEnd(96, "1"), rtMr0: "2".repeat(96), rtMr1: "3".repeat(96), rtMr2: "4".repeat(96) };
  let src = readFileSync(file, "utf8");
  src = addComposeTemplate(src, "gateway", D("e"), "gw */ test\nline");
  src = addComposeTemplate(src, "model", D("f"), "model test");
  src = addOsMeasurement(src, "model", os, "os test");
  assert.throws(() => addComposeTemplate(src, "gateway", "abc", "bad"));
  const dir = mkdtempSync(path.join(tmpdir(), "rotation-"));
  const out = path.join(dir, "measurements.ts");
  writeFileSync(out, src);
  const mod = (await import(pathToFileURL(out).href)) as typeof import("../lib/near-ai/measurements");
  const { gateway, model } = mod.DEFAULT_TRUSTED_MEASUREMENTS;
  const { DEFAULT_TRUSTED_MEASUREMENTS: before } = await import("../lib/near-ai/measurements");
  assert.deepEqual(gateway.composeTemplates, [...before.gateway.composeTemplates, D("e")]);
  assert.deepEqual(model.composeTemplates, [...before.model.composeTemplates, D("f")]);
  assert.deepEqual(gateway.os, before.gateway.os);
  assert.deepEqual(model.os, [...before.model.os, os]);
  assert.ok(!src.includes("gw */ test\nline"));
});
