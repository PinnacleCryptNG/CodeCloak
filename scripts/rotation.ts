// Pure helpers for scripts/rotation-watch.ts: summarise an app_compose for human review and add new values to
// DEFAULT_TRUSTED_MEASUREMENTS in lib/near-ai/measurements.ts. No network access here.
import { createHash } from "node:crypto";
import type { OsMeasurement } from "../lib/near-ai/measurements";

export type Role = "gateway" | "model";

export type ComposeImage = {
  ref: string;
  resolved: string;
  envVar?: string;
  pinned: boolean;
  overridable: boolean;
};

export type ComposeSummary = {
  name: string;
  images: ComposeImage[];
  preLaunchScript?: { sha256: string; text: string };
  flags: Record<string, unknown>;
  allowedEnvs: string[];
};

const IMAGE_RE = /^\s*image:\s*["']?([^\s"']+)["']?\s*$/gm;
const ENV_REF_RE = /^\$\{([A-Za-z_][A-Za-z0-9_]*)(?::?-([^}]*))?\}$/;
const DIGEST_RE = /@sha256:[0-9a-f]{64}$/;
const FLAG_KEYS = [
  "runner",
  "kms_enabled",
  "gateway_enabled",
  "local_key_provider_enabled",
  "public_logs",
  "public_sysinfo",
  "no_instance_id",
  "secure_time",
];

const sha256 = (text: string) => createHash("sha256").update(text, "utf8").digest("hex");

export function summarizeCompose(appCompose: string): ComposeSummary {
  const c = JSON.parse(appCompose) as Record<string, unknown>;
  const yaml = typeof c.docker_compose_file === "string" ? c.docker_compose_file : "";
  const allowedEnvs = Array.isArray(c.allowed_envs) ? c.allowed_envs.map(String) : [];
  const images = [...yaml.matchAll(IMAGE_RE)].map((m): ComposeImage => {
    const ref = m[1];
    const env = ENV_REF_RE.exec(ref);
    const resolved = env ? (env[2] ?? "") : ref;
    return {
      ref,
      resolved,
      envVar: env?.[1],
      pinned: DIGEST_RE.test(resolved),
      overridable: !!env && allowedEnvs.includes(env[1]),
    };
  });
  const script = typeof c.pre_launch_script === "string" && c.pre_launch_script.length > 0 ? c.pre_launch_script : undefined;
  return {
    name: String(c.name ?? ""),
    images,
    preLaunchScript: script ? { sha256: sha256(script), text: script } : undefined,
    flags: Object.fromEntries(FLAG_KEYS.filter((k) => k in c).map((k) => [k, c[k]])),
    allowedEnvs,
  };
}

/** Reasons a compose must not be allowlisted automatically. Empty = acceptable for a human-reviewed PR. */
export function composeBlockers(summary: ComposeSummary): string[] {
  const out: string[] = [];
  if (summary.images.length === 0) out.push("no images found in docker_compose_file");
  for (const img of summary.images) if (!img.pinned) out.push(`image not pinned by sha256 digest: ${img.ref}`);
  if (summary.flags.public_logs === true) out.push("public_logs is true");
  return out;
}

/** Short label for an allowlist comment, e.g. "dstack-0.5.12, cloud-api@sha256:cabf2003". */
export function composeLabel(summary: ComposeSummary): string {
  const near = summary.images
    .map((i) => /^nearaidev\/([^@]+)@sha256:([0-9a-f]{8})/.exec(i.resolved))
    .filter((m): m is RegExpExecArray => !!m)
    .map((m) => `${m[1]}@sha256:${m[2]}`);
  return [summary.name, ...new Set(near)].filter(Boolean).join(", ");
}

const clean = (comment: string) => comment.replace(/[\r\n]+/g, " ").replace(/\*\//g, "* /").trim();

function insertBefore(src: string, role: Role, key: "os" | "composeTemplates", text: string): string {
  const root = src.indexOf("DEFAULT_TRUSTED_MEASUREMENTS: TrustedMeasurements = {");
  const roleAt = src.indexOf(`\n  ${role}: {\n`, root);
  const open = src.indexOf(`\n    ${key}: [\n`, roleAt);
  const close = src.indexOf("\n    ],\n", open);
  const nextRole = src.indexOf("\n  model: {\n", roleAt + 1);
  if (root < 0 || roleAt < 0 || open < 0 || close < 0 || (role === "gateway" && close > nextRole)) {
    throw new Error(`measurements.ts: ${role}.${key} array not found`);
  }
  return src.slice(0, close + 1) + text + src.slice(close + 1);
}

export function addOsMeasurement(src: string, role: Role, m: OsMeasurement, comment: string): string {
  const entry =
    `      {\n        // ${clean(comment)}\n` +
    `        mrTd: "${m.mrTd}",\n        rtMr0: "${m.rtMr0}",\n        rtMr1: "${m.rtMr1}",\n        rtMr2: "${m.rtMr2}",\n      },\n`;
  return insertBefore(src, role, "os", entry);
}

export function addComposeTemplate(src: string, role: Role, hash: string, comment: string): string {
  if (!/^[0-9a-f]{64}$/.test(hash)) throw new Error("compose template hash must be 64 hex chars");
  return insertBefore(src, role, "composeTemplates", `      "${hash}", // ${clean(comment)}\n`);
}
