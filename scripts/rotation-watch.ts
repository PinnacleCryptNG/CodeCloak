/**
 * npx tsx scripts/rotation-watch.ts [--rounds N] [--write] [--report file.md]
 * Polls NEAR AI Cloud attestation reports (no API key), and finds enclave measurements that are not in
 * DEFAULT_TRUSTED_MEASUREMENTS. Each value comes from a dcap-qvl-verified, non-debug quote whose MRCONFIGID
 * matches its app_compose. --write adds acceptable new values to lib/near-ai/measurements.ts; --report writes a
 * Markdown review report. Run by .github/workflows/near-rotation-watch.yml, which opens a PR for a human to merge.
 * Exit codes: 0 = done (see "changed"/"rejected" in $GITHUB_OUTPUT), 1 = could not fetch or verify any report.
 */
import { randomBytes } from "node:crypto";
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { ACCEPTED_TCB_STATUSES, NEARAI_BASE_URL, type AttestationResponse, type RawReport } from "../lib/near-ai/attestation";
import { DEFAULT_TRUSTED_MEASUREMENTS, type OsMeasurement } from "../lib/near-ai/measurements";
import { composeTemplateHash, expectedMrConfigId, hexToBuffer, isDebugEnabled, readAppCompose, verifyQuoteWithDcap } from "../lib/near-ai/tdx";
import { addComposeTemplate, addOsMeasurement, composeBlockers, composeLabel, summarizeCompose, type ComposeSummary, type Role } from "./rotation";

const MODELS = ["Qwen/Qwen3.8-27B", "z-ai/glm-5.3-flash"];
const MEASUREMENTS_FILE = path.resolve(__dirname, "../lib/near-ai/measurements.ts");

const arg = (name: string) => {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : undefined;
};
const rounds = Number(arg("--rounds") ?? 6);
const reportPath = arg("--report");
const write = process.argv.includes("--write");
const today = new Date().toISOString().slice(0, 10);

type Finding = {
  role: Role;
  label: string;
  tcb: string;
  template?: { hash: string; summary: ComposeSummary };
  os?: { m: OsMeasurement; osImageHash: string };
  blockers: string[];
};

const findings = new Map<string, Finding>();
let verifiedReports = 0;
const errors: string[] = [];

function osImageHash(info: unknown): string {
  try {
    const i = (typeof info === "string" ? JSON.parse(info) : info) as { vm_config?: unknown } | undefined;
    const vm = typeof i?.vm_config === "string" ? JSON.parse(i.vm_config) : i?.vm_config;
    return String((vm as { os_image_hash?: unknown } | undefined)?.os_image_hash ?? "");
  } catch {
    return "";
  }
}

async function inspect(role: Role, report: RawReport | undefined, label: string) {
  if (!report) throw new Error(`${label}: report missing`);
  const q = await verifyQuoteWithDcap(String(report.intel_quote ?? ""));
  const appCompose = readAppCompose(report.info);
  if (!hexToBuffer(q.mrConfigId, "mr_config_id").equals(expectedMrConfigId(appCompose))) throw new Error(`${label}: MRCONFIGID mismatch`);
  verifiedReports++;
  const policy = DEFAULT_TRUSTED_MEASUREMENTS[role];
  const os: OsMeasurement = { mrTd: q.mrTd, rtMr0: q.rtMr0, rtMr1: q.rtMr1, rtMr2: q.rtMr2 };
  const osKnown = policy.os.some((m) => m.mrTd === os.mrTd && m.rtMr0 === os.rtMr0 && m.rtMr1 === os.rtMr1 && m.rtMr2 === os.rtMr2);
  const hash = composeTemplateHash(appCompose);
  const templateKnown = policy.composeTemplates.includes(hash);
  if (osKnown && templateKnown) return;

  const summary = summarizeCompose(appCompose);
  const blockers = composeBlockers(summary);
  if (!ACCEPTED_TCB_STATUSES.includes(q.status)) blockers.push(`TCB status ${q.status} is not accepted`);
  if (isDebugEnabled(q.tdAttributes)) blockers.push("TDX debug mode is enabled");
  if (role === "model" && !report.nvidia_payload) blockers.push("model report has no nvidia_payload");

  const key = `${role}:${templateKnown ? "" : hash}:${osKnown ? "" : JSON.stringify(os)}`;
  if (findings.has(key)) return;
  findings.set(key, {
    role,
    label,
    tcb: q.status,
    template: templateKnown ? undefined : { hash, summary },
    os: osKnown ? undefined : { m: os, osImageHash: osImageHash(report.info) },
    blockers,
  });
}

async function poll() {
  for (let round = 0; round < rounds; round++) {
    for (const model of MODELS) {
      try {
        const params = new URLSearchParams({ model, provider: "near", include_tls_fingerprint: "false", signing_algo: "ecdsa", nonce: randomBytes(32).toString("hex") });
        const res = await fetch(`${NEARAI_BASE_URL}/attestation/report?${params}`, {
          headers: { Accept: "application/json", "x-no-aliasing": "true" },
          signal: AbortSignal.timeout(30_000),
        });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const body = (await res.json()) as AttestationResponse;
        await inspect("gateway", body.gateway_attestation, `${model} gateway`);
        for (const [i, m] of (body.model_attestations ?? []).entries()) await inspect("model", m, `${model} model[${i}]`);
      } catch (error) {
        errors.push(`${model} round ${round + 1}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
  }
}

function renderFinding(f: Finding): string {
  const lines = [`### ${f.role}: ${f.label} (TCB ${f.tcb})`, ""];
  if (f.blockers.length) lines.push("**Not added. Fix or review by hand:**", ...f.blockers.map((b) => `- ${b}`), "");
  if (f.os) {
    lines.push(`New OS measurement (os_image_hash \`${f.os.osImageHash || "unknown"}\`):`, "```", JSON.stringify(f.os.m, null, 2), "```", "");
  }
  if (f.template) {
    const s = f.template.summary;
    lines.push(`New compose template \`${f.template.hash}\` (\`${s.name}\`)`, "", "| image | pinned | overridable via allowed_envs |", "| --- | --- | --- |");
    for (const i of s.images) lines.push(`| \`${i.resolved || i.ref}\` | ${i.pinned ? "yes" : "**NO**"} | ${i.overridable ? `**yes** (${i.envVar})` : "no"} |`);
    lines.push("", `Flags: \`${JSON.stringify(s.flags)}\``, "", `allowed_envs: \`${s.allowedEnvs.join(", ") || "none"}\``, "");
    if (s.preLaunchScript) {
      lines.push(`pre_launch_script sha256 \`${s.preLaunchScript.sha256}\`:`, "<details><summary>script</summary>", "", "```sh", s.preLaunchScript.text, "```", "</details>", "");
    } else {
      lines.push("pre_launch_script: none", "");
    }
  }
  return lines.join("\n");
}

async function main() {
  await poll();
  if (verifiedReports === 0) {
    process.stderr.write(`no report could be fetched and verified:\n${errors.join("\n")}\n`);
    process.exit(1);
  }
  const all = [...findings.values()];
  const accepted = all.filter((f) => f.blockers.length === 0);
  const rejected = all.filter((f) => f.blockers.length > 0);

  if (write && accepted.length) {
    let src = readFileSync(MEASUREMENTS_FILE, "utf8");
    const added = new Set<string>();
    for (const f of accepted) {
      if (f.os && !added.has(`${f.role}:${JSON.stringify(f.os.m)}`)) {
        added.add(`${f.role}:${JSON.stringify(f.os.m)}`);
        src = addOsMeasurement(src, f.role, f.os.m, `os_image_hash ${f.os.osImageHash.slice(0, 8) || "unknown"} (rotation-watch, ${today})`);
      }
      if (f.template && !added.has(`${f.role}:${f.template.hash}`)) {
        added.add(`${f.role}:${f.template.hash}`);
        src = addComposeTemplate(src, f.role, f.template.hash, `${composeLabel(f.template.summary)} (${f.label.split(" ")[0]}, rotation-watch, ${today})`);
      }
    }
    writeFileSync(MEASUREMENTS_FILE, src);
  }

  const summary = `${verifiedReports} verified reports, ${accepted.length} new value set(s) to review, ${rejected.length} rejected, ${errors.length} fetch error(s)`;
  if (reportPath) {
    const body = [
      "## NEAR AI Cloud enclave rotation",
      "",
      `rotation-watch saw measurements that are not on the allowlist, so production reviews fail closed with \`403 attestation_failed\` until these are reviewed and merged. ${summary}.`,
      "",
      "Every value below comes from a dcap-qvl-verified, non-debug TDX quote whose MRCONFIGID matches its app_compose. **Review the images and pre_launch_script before merging**: this decides what CodeCloak trusts with user code.",
      "",
      ...all.map(renderFinding),
      ...(errors.length ? ["<details><summary>fetch errors</summary>", "", ...errors.map((e) => `- ${e}`), "</details>"] : []),
    ].join("\n");
    writeFileSync(reportPath, `${body}\n`);
  }
  process.stdout.write(`${summary}\n`);
  if (process.env.GITHUB_OUTPUT) {
    appendFileSync(process.env.GITHUB_OUTPUT, `changed=${write && accepted.length > 0}\nrejected=${rejected.length > 0}\n`);
  }
}

main().catch((error: unknown) => {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  process.exit(1);
});
