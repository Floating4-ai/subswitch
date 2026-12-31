/**
 * SUB/SWITCH entrypoint.
 * Loads environment secrets, migrates or reads data/config.json, restores
 * persisted events/cooldowns, optionally starts the opt-in update checker,
 * and launches the zero-dependency HTTP proxy and dashboard server.
 */
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { Writable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import {
  readEnvFile,
  writeEnvFile,
  readJsonFile,
  writeJsonFile,
  loadOrMigrateConfig,
} from './config.mjs';
import { accountsFile, createAccounts } from './accounts.mjs';
import { createSwitchProxy } from './proxy.mjs';
import { createUpdateChecker } from './updates.mjs';
import { validateConfig } from './validate.mjs';
import { replayJsonlRecords, generateEvidenceReport } from './replay.mjs';
import { buildTrustBoundaryReport, verifyAuditLogFile } from './security.mjs';
import { createFaultInjectingFetch, FAULT_MODES } from './faults.mjs';
import { auditChainDiversity } from './diversity.mjs';
import { checkCatalogProvenance } from './catalog.mjs';
import { validatePolicyConfig } from './policy.mjs';
import { loadCanaryProbes, loadCanaryState, saveCanaryState, runCanarySuite } from './canary.mjs';

const APP_VERSION = '4.3.0';

const envFilePath = path.resolve(process.env.ENV_FILE_PATH || '.env');

const fileEnv = readEnvFile(envFilePath);
const mergedEnv = { ...process.env, ...fileEnv };

// ENV_FILE_PATH must come from the real environment; every other path may also be set in .env.
const configFilePath = path.resolve(mergedEnv.CONFIG_FILE_PATH || './data/config.json');
const accountsFilePath = path.resolve(mergedEnv.ACCOUNTS_FILE_PATH || path.join(path.dirname(configFilePath), 'accounts.json'));
const eventsFilePath = path.resolve(mergedEnv.EVENTS_FILE_PATH || './data/events.json');
const cooldownsFilePath = path.resolve(mergedEnv.COOLDOWNS_FILE_PATH || './data/cooldowns.json');
const capacityFilePath = path.resolve(mergedEnv.CAPACITY_FILE_PATH || './data/capacity.json');

const port = Number(mergedEnv.PORT || 8787);
const host = mergedEnv.HOST || '0.0.0.0';


// --verify-audit [path] [--json]
const verifyAuditIdx = process.argv.indexOf('--verify-audit');
if (verifyAuditIdx !== -1) {
  const nextArg = process.argv[verifyAuditIdx + 1];
  const explicitPath = nextArg && !nextArg.startsWith('--') ? nextArg : '';
  const targetPath = path.resolve(explicitPath || mergedEnv.AUDIT_LOG_PATH || './data/audit.jsonl');
  const asJson = process.argv.includes('--json');
  const res = verifyAuditLogFile(targetPath);
  if (asJson) {
    console.log(JSON.stringify({ file: targetPath, ...res }));
  } else if (res.ok) {
    console.log(`[verify-audit] OK: ${res.count} entry/entries verified in ${targetPath}`);
  } else if (res.exitCode === 1) {
    console.error(`[verify-audit] TAMPERED at line ${res.brokenAt}: ${res.reason}`);
  } else {
    console.error(`[verify-audit] ERROR: ${res.error || res.reason || 'unreadable audit file'}`);
  }
  process.exit(res.exitCode);
}

// --reset-password <name>: for the owner of the server, when nobody can log in any more.
const resetIdx = process.argv.indexOf('--reset-password');
if (resetIdx !== -1) {
  const name = String(process.argv[resetIdx + 1] || '').trim();
  if (!name || name.startsWith('--')) {
    console.error('[accounts] Use: node src/server.mjs --reset-password <name>');
    process.exit(1);
  }
  const ask = (label) => new Promise((resolve) => {
    process.stdout.write(label);
    if (!process.stdin.isTTY) { let all = ''; process.stdin.setEncoding('utf8').on('data', (d) => { all += d; }).on('end', () => resolve(all.split(/\r?\n/)[0])); return; }
    const rl = readline.createInterface({ input: process.stdin, output: new Writable({ write: (_c, _e, done) => done() }), terminal: true });
    rl.question('', (answer) => { rl.close(); process.stdout.write('\n'); resolve(answer); });
  });
  try {
    const password = await ask(`New password for "${name}" (nothing shows while you type): `);
    if (process.stdin.isTTY && password !== await ask('The same password again: ')) throw new Error('The two passwords are different. Nothing was changed.');
    const done = await createAccounts({ store: accountsFile(accountsFilePath) }).rescue(name, password);
    console.log(`[accounts] ${done === 'created' ? `Created the admin account "${name}".` : `"${name}" has a new password and is an admin. Older logins of this account are closed.`} No restart needed.`);
    process.exit(0);
  } catch (err) {
    console.error(`[accounts] ${err.message}`);
    process.exit(1);
  }
}

// --init <preset> [--force]
const initIdx = process.argv.indexOf('--init');
if (initIdx !== -1) {
  const presetName = process.argv[initIdx + 1];
  const force = process.argv.includes('--force');
  const presetMap = {
    'coding-agent-dual-cloud': 'coding-agent-dual-cloud.json',
    'chat-cloud-plus-ollama': 'chat-cloud-plus-ollama.json',
    'homelab-local-only': 'homelab-local-only.json',
  };
  const fileName = presetMap[presetName];
  if (!presetName || !fileName) {
    console.error(`[init] ERROR: Unknown preset "${presetName || ''}". Valid presets: ${Object.keys(presetMap).join(', ')}`);
    process.exit(1);
  }
  if (fs.existsSync(configFilePath) && !force) {
    console.error(`[init] ERROR: ${configFilePath} already exists. Re-run with --force to overwrite.`);
    process.exit(1);
  }
  const srcPreset = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'examples', fileName);
  if (!fs.existsSync(srcPreset)) {
    console.error(`[init] ERROR: Preset file not found: ${srcPreset}`);
    process.exit(1);
  }
  const presetData = JSON.parse(fs.readFileSync(srcPreset, 'utf8'));
  const v = validateConfig(presetData, { env: mergedEnv });
  for (const w of v.warnings) console.warn(`[check] WARN: ${w}`);
  for (const e of v.errors) console.error(`[check] ERROR: ${e}`);
  if (!v.ok) {
    console.error(`[init] FAILED: preset "${presetName}" has ${v.errors.length} validation error(s); did not write ${configFilePath}.`);
    process.exit(1);
  }
  writeJsonFile(configFilePath, presetData);
  console.log(`[init] Wrote preset "${presetName}" to ${configFilePath}`);
  console.log(`[check] Summary: ${presetData.lanes.length} route(s), ${presetData.providers.length} cloud provider(s), ${v.errors.length} error(s), ${v.warnings.length} warning(s).`);
  process.exit(0);
}

// --simulate-fault <mode> (dev/test only — strictly process.env, never .env)
let faultFetchImpl = undefined;
const faultIdx = process.argv.indexOf('--simulate-fault');
if (faultIdx !== -1) {
  const mode = process.argv[faultIdx + 1];
  if (String(process.env.SUBSWITCH_DEV_FAULTS || '') !== '1') {
    console.error('[fault] ERROR: --simulate-fault is dev-only and requires SUBSWITCH_DEV_FAULTS=1 in process.env.');
    process.exit(1);
  }
  if (!mode || !FAULT_MODES.includes(mode)) {
    console.error(`[fault] ERROR: Unknown fault mode "${mode || ''}". Valid modes: ${FAULT_MODES.join(', ')}`);
    process.exit(1);
  }
  faultFetchImpl = createFaultInjectingFetch(mode);
  console.warn(`[fault] WARNING: Dev fault-injection active (${mode}).`);
}

if (process.argv.includes('--check')) {
  const loaded = loadOrMigrateConfig({ configFilePath, fileEnv, dryRun: true });
  const candidate = loaded.config;
  if (loaded.migrated) {
    console.log(`[check] would migrate from .env (dry-run; did not write ${configFilePath})`);
  } else if (loaded.created) {
    console.log(`[check] would create from defaults (dry-run; did not write ${configFilePath})`);
  } else {
    console.log(`[check] checked existing config: ${configFilePath}`);
  }
  const result = validateConfig(candidate, { env: mergedEnv });
  for (const w of result.warnings) console.warn(`[check] WARN: ${w}`);
  for (const e of result.errors) console.error(`[check] ERROR: ${e}`);
  const trustReport = buildTrustBoundaryReport(candidate, { env: mergedEnv });
  console.log(`[check] Trust boundary: ${trustReport.credentialBearingTargets.length} credential-bearing target(s), ${trustReport.callerInfluencableRoutes.length} route(s), ${trustReport.taskRulesCount} task rule(s), ${trustReport.privateNetworkTargets.length} private/local target(s)`);
  for (const t of trustReport.credentialBearingTargets) {
    console.log(`[check]   cred-target: ${t.provider} -> ${t.baseUrl} (${t.configuredCount}/${t.keySources.length} key(s) configured)`);
  }
  for (const r of trustReport.callerInfluencableRoutes) {
    const aliasStr = r.aliases.length > 0 ? r.aliases.join(', ') : '-';
    console.log(`[check]   route: ${r.channel} aliases=[${aliasStr}] taskOverrides=${r.taskOverridesCount}`);
  }
  for (const p of trustReport.privateNetworkTargets) {
    console.log(`[check]   private-target: ${p.provider} -> ${p.baseUrl} (${p.note})`);
  }
  console.log(`[check] Tool ledger: maxEntries=${candidate.toolLedgerMaxEntries ?? 2000}, ttlMs=${candidate.toolLedgerTtlMs ?? 3_600_000}, orphanThresholdMs=${candidate.toolLedgerOrphanThresholdMs ?? 120_000}`);
  const provCheck = checkCatalogProvenance(candidate.catalogProvenance);
  for (const w of provCheck.warnings) console.warn(`[check] WARN: ${w}`);
  const provMap = new Map((Array.isArray(candidate.providers) ? candidate.providers : []).map((pr) => [pr.id, pr]));
  let diversityWarningCount = 0;
  for (const lane of (Array.isArray(candidate.lanes) ? candidate.lanes : [])) {
    const resolved = (Array.isArray(lane.models) ? lane.models : []).map((spec) => {
      const s = String(spec || '');
      const colon = s.indexOf(':');
      const pid = colon > 0 ? s.slice(0, colon) : 'gemini';
      const model = colon > 0 ? s.slice(colon + 1) : s;
      const prov = provMap.get(pid);
      return { provider: pid, providerType: prov?.type || '', model, baseUrl: prov?.baseUrl || '', credentials: [{ id: prov?.apiKeyEnv || 'default' }] };
    });
    const div = auditChainDiversity(resolved, { laneId: lane.id });
    diversityWarningCount += div.warnings.length;
    for (const w of div.warnings) console.warn(`[check] WARN [diversity:${lane.id}] (score=${div.score}): ${w}`);
  }
  const totalWarningCount = result.warnings.length + provCheck.warnings.length + diversityWarningCount;
  const warnDetail = `${totalWarningCount} warning(s): ${result.warnings.length} config, ${provCheck.warnings.length} catalog, ${diversityWarningCount} diversity`;
  if (result.ok) {
    const _lanesN = Array.isArray(candidate.lanes) ? candidate.lanes.length : 0;
    const _provsN = Array.isArray(candidate.providers) ? candidate.providers.length : 0;
    console.log(`[check] Summary: Ready with ${_lanesN} route(s) and ${_provsN} provider(s) (${warnDetail}).`);
    console.log(`[check] OK: ${configFilePath} (${totalWarningCount} warning(s))`);
    process.exit(0);
  }
  console.error(`[check] FAILED: ${result.errors.length} error(s), ${warnDetail}`);
  process.exit(1);
}


const replayFlagIdx = process.argv.indexOf('--replay');
if (replayFlagIdx !== -1) {
  const replayFile = process.argv[replayFlagIdx + 1];
  if (!replayFile) {
    console.error('[replay] ERROR: Missing file path after --replay <captured.jsonl>');
    process.exit(1);
  }
  const absReplay = path.resolve(replayFile);
  if (!fs.existsSync(absReplay)) {
    console.error(`[replay] ERROR: File not found: ${absReplay}`);
    process.exit(2);
  }
  const policyFlagIdx = process.argv.indexOf('--policy');
  let policyObj = null;
  if (policyFlagIdx !== -1) {
    const policyFile = process.argv[policyFlagIdx + 1];
    if (!policyFile) {
      console.error('[replay] ERROR: Missing file path after --policy <policy.json>');
      process.exit(2);
    }
    const absPolicy = path.resolve(policyFile);
    if (!fs.existsSync(absPolicy)) {
      console.error(`[replay] ERROR: Policy file not found: ${absPolicy}`);
      process.exit(2);
    }
    try {
      policyObj = JSON.parse(fs.readFileSync(absPolicy, 'utf8'));
    } catch (err) {
      console.error(`[replay] ERROR: Invalid JSON in policy file: ${err.message}`);
      process.exit(2);
    }
    const pv = validatePolicyConfig(policyObj);
    if (!pv.ok) {
      console.error(`[replay] ERROR: Invalid policy: ${pv.errors.join('; ')}`);
      process.exit(2);
    }
  }
  const rawCfg = readJsonFile(configFilePath, null);
  const candidate = rawCfg ?? loadOrMigrateConfig({ configFilePath, fileEnv, dryRun: true }).config;
  const asJson = process.argv.includes('--json');
  const asReport = process.argv.includes('--report');
  const outFlagIdx = process.argv.indexOf('--out');
  const outPathArg = outFlagIdx !== -1 ? process.argv[outFlagIdx + 1] : '';
  if (outFlagIdx !== -1 && (!outPathArg || outPathArg.startsWith('--'))) {
    console.error('[replay] ERROR: Missing file path after --out <report.md>');
    process.exit(2);
  }
  let jsonlText = '';
  try {
    jsonlText = fs.readFileSync(absReplay, 'utf8');
  } catch (err) {
    console.error(`[replay] ERROR: Unreadable JSONL file: ${err.message}`);
    process.exit(2);
  }
  const summary = replayJsonlRecords(candidate, jsonlText, { policy: policyObj });
  const rejectMalformed = (policyFlagIdx !== -1 || asReport) && summary.total === 0;
  if (summary.skippedInvalid > 0 && (asReport || rejectMalformed)) {
    const validLines = new Set(summary.results.map((result) => result.line));
    const firstInvalidLine = jsonlText.split(/\r?\n/).findIndex(
      (line, index) => line.trim() && !validLines.has(index + 1)
    ) + 1;
    const level = rejectMalformed ? 'ERROR' : 'WARNING';
    console.error(`[replay] ${level}: Malformed JSONL at line ${firstInvalidLine} (${summary.skippedInvalid} invalid line(s), ${summary.total} valid)`);
    if (rejectMalformed) process.exit(2);
  }
  if (asReport) {
    const gatePass = summary.mismatched === 0 && summary.policyFailed === 0;
    if (asJson) {
      const payload = {
        version: APP_VERSION,
        inputFile: replayFile,
        gate: gatePass ? 'PASS' : 'FAIL',
        total: summary.total,
        matched: summary.matched,
        mismatched: summary.mismatched,
        skippedInvalid: summary.skippedInvalid,
        policyPassed: summary.policyPassed,
        policyWarned: summary.policyWarned,
        policyFailed: summary.policyFailed,
        topViolatedRules: summary.topViolatedRules,
        estimatedCostDeltaUsd: summary.estimatedCostDeltaUsd,
        evidence: summary.evidence,
      };
      const serialized = `${JSON.stringify(payload, null, 2)}\n`;
      if (outPathArg) {
        const absOut = path.resolve(outPathArg);
        fs.mkdirSync(path.dirname(absOut), { recursive: true });
        fs.writeFileSync(absOut, serialized, 'utf8');
        console.log(`[replay] Wrote JSON evidence report to ${absOut}`);
      } else {
        process.stdout.write(serialized);
      }
    } else {
      const md = generateEvidenceReport(summary, {
        jsonlText,
        policy: policyObj,
        config: candidate,
        version: APP_VERSION,
        inputFile: replayFile,
      });
      if (outPathArg) {
        const absOut = path.resolve(outPathArg);
        fs.mkdirSync(path.dirname(absOut), { recursive: true });
        fs.writeFileSync(absOut, md, 'utf8');
        console.log(`[replay] Wrote evidence report to ${absOut}`);
      } else {
        process.stdout.write(md);
      }
    }
    process.exit(gatePass ? 0 : 1);
  }
  if (asJson) {
    for (const r of summary.results) {
      console.log(JSON.stringify({
        line: r.line,
        requestId: r.requestId,
        channel: r.channel,
        matchedBy: r.matchedBy,
        expectedChannel: r.expectedChannel,
        channelMatch: r.channelMatch,
        decisionMatch: r.decisionMatch,
        ...(policyObj ? { policyMatch: r.policyMatch, policyViolations: r.policyViolations } : {}),
        contextFloor: r.contextFloor,
        firstReadyCandidate: r.firstReadyCandidate,
      }));
    }
  } else {
    for (const r of summary.results) {
      const okRow = r.channelMatch && r.decisionMatch && r.policyMatch;
      const tag = okRow ? 'MATCH' : 'DIFF ';
      const exp = r.expectedChannel ? ` (expected=${r.expectedChannel})` : '';
      const floor = r.contextFloor !== null ? ` floor=${r.contextFloor}` : '';
      const pInfo = policyObj ? ` policyMatch=${r.policyMatch}` : '';
      console.log(`[replay] ${tag} line=${r.line} channel=${r.channel || '-'} by=${r.matchedBy}${exp}${floor} first=${r.firstReadyCandidate || '-'} decisionMatch=${r.decisionMatch}${pInfo}`);
    }
    console.log(`[replay] ${summary.total} request(s): ${summary.matched} matched, ${summary.mismatched} mismatched, ${summary.skippedInvalid} invalid`);
    if (policyObj) {
      const top = summary.topViolatedRules.map((x) => `${x.id}(${x.count})`).join(', ') || 'none';
      console.log(`[replay] Policy gate: pass=${summary.policyPassed} warn=${summary.policyWarned} fail=${summary.policyFailed} topRules=[${top}] estCostDeltaUsd=${summary.estimatedCostDeltaUsd}`);
    }
  }
  process.exit(summary.mismatched === 0 && summary.policyFailed === 0 ? 0 : 1);
}

const canaryFlagIdx = process.argv.indexOf('--canary');
if (canaryFlagIdx !== -1) {
  const onlyTarget = process.argv[canaryFlagIdx + 1] && !process.argv[canaryFlagIdx + 1].startsWith('--')
    ? process.argv[canaryFlagIdx + 1]
    : null;
  const rawCfg = readJsonFile(configFilePath, null);
  const candidate = rawCfg ?? loadOrMigrateConfig({ configFilePath, fileEnv, dryRun: true }).config;
  const probesPath = path.resolve(path.dirname(configFilePath), 'canary-probes.json');
  const statePath = path.resolve(path.dirname(configFilePath), 'canary-state.json');
  const probes = loadCanaryProbes(probesPath);
  const state = loadCanaryState(statePath);
  const provMap = new Map((Array.isArray(candidate.providers) ? candidate.providers : []).map((p) => [p.id, p]));
  const targets = [];
  const seen = new Set();
  for (const lane of (Array.isArray(candidate.lanes) ? candidate.lanes : [])) {
    for (const spec of (Array.isArray(lane.models) ? lane.models : [])) {
      const s = String(spec || '');
      if (onlyTarget && s !== onlyTarget) continue;
      if (seen.has(s)) continue;
      seen.add(s);
      const colon = s.indexOf(':');
      const pid = colon > 0 ? s.slice(0, colon) : 'gemini';
      const model = colon > 0 ? s.slice(colon + 1) : s;
      const prov = provMap.get(pid);
      if (!prov || !prov.baseUrl) continue;
      const apiKey = mergedEnv[prov.apiKeyEnv] || '';
      targets.push({ provider: pid, model, upstreamModel: model, baseUrl: prov.baseUrl, apiKey });
    }
  }
  let anyFail = false;
  for (const t of targets) {
    const res = await runCanarySuite({ target: t, probes, previousState: state });
    state.targets[res.targetKey] = {
      provider: res.provider,
      model: res.model,
      pass: res.pass,
      drifted: res.drifted,
      baselineHash: res.baselineHash,
      signatureHash: res.signatureHash,
      checkedAt: res.checkedAt,
    };
    const tag = res.pass ? 'PASS' : 'FAIL';
    const driftTag = res.drifted ? ' DRIFT' : '';
    console.log(`[canary] ${tag}${driftTag} ${res.targetKey} hash=${res.signatureHash}`);
    if (!res.pass) anyFail = true;
  }
  saveCanaryState(statePath, state);
  console.log(`[canary] Checked ${targets.length} target(s). State saved to ${statePath}`);
  process.exit(anyFail ? 1 : 0);
}

const { config, migrated, created } = loadOrMigrateConfig({ configFilePath, fileEnv });

/** Collect runtime environment variables as an in-memory secrets map. */
function readSecrets(env) {
  const secrets = {};
  for (const [k, v] of Object.entries(env)) {
    if (v !== undefined) secrets[k] = String(v);
  }
  return secrets;
}

const initialSecrets = readSecrets(mergedEnv);
const initialEvents = (() => {
  const parsed = readJsonFile(eventsFilePath, []);
  return Array.isArray(parsed) ? parsed.slice(0, config.maxEvents || 80) : [];
})();
const initialCooldowns = (() => {
  const parsed = readJsonFile(cooldownsFilePath, {});
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
  const nowMs = Date.now();
  const active = {};
  for (const [key, until] of Object.entries(parsed)) {
    if (typeof key === 'string' && Number.isFinite(until) && until > nowMs) {
      active[key] = until;
    }
  }
  return active;
})();

const initialCapacity = readJsonFile(capacityFilePath, null);

const updateCheckEnabled = String(mergedEnv.SUBSWITCH_UPDATE_CHECK || 'false').toLowerCase() === 'true';
const updateChecker = createUpdateChecker({
  currentVersion: APP_VERSION,
  enabled: updateCheckEnabled,
  url: String(mergedEnv.SUBSWITCH_UPDATE_URL || '').trim(),
});

const { server, gracefulShutdown } = createSwitchProxy({
  initialConfig: config,
  initialSecrets,
  initialEvents,
  initialCooldowns,
  initialCapacity,
  proxyApiKey: mergedEnv.PROXY_API_KEY || '',
  adminPassword: mergedEnv.ADMIN_PASSWORD || '',
  port,
  assistantApplyEnabled: String(mergedEnv.ASSISTANT_APPLY || '').trim().toLowerCase() === 'on',
  auditFilePath: mergedEnv.AUDIT_LOG_PATH || '',
  idempotencyFilePath: mergedEnv.IDEMPOTENCY_LEDGER_PATH || '',
  toolLedgerFilePath: mergedEnv.TOOL_LEDGER_PATH || '',
  toolLedgerMaxEntries: Number(mergedEnv.TOOL_LEDGER_MAX_ENTRIES || config.toolLedgerMaxEntries || 2000),
  toolLedgerTtlMs: Number(mergedEnv.TOOL_LEDGER_TTL_MS || config.toolLedgerTtlMs || 3_600_000),
  toolLedgerOrphanThresholdMs: Number(mergedEnv.TOOL_LEDGER_ORPHAN_THRESHOLD_MS || config.toolLedgerOrphanThresholdMs || 120_000),
  // Only variables that are set may override the `admission` block in config.json.
  admissionLimits: Object.fromEntries(Object.entries({
    maxGlobal: mergedEnv.MAX_IN_FLIGHT_GLOBAL,
    maxStream: mergedEnv.MAX_IN_FLIGHT_STREAM,
    maxNonStream: mergedEnv.MAX_IN_FLIGHT_NON_STREAM,
    maxPerChannel: mergedEnv.MAX_IN_FLIGHT_PER_CHANNEL,
    maxQueueDepth: mergedEnv.MAX_QUEUE_DEPTH,
    maxQueueWaitMs: mergedEnv.MAX_QUEUE_WAIT_MS,
  }).filter(([, v]) => v !== undefined && String(v).trim() !== '' && Number.isFinite(Number(v))).map(([k, v]) => [k, Number(v)])),
  ...(faultFetchImpl ? { fetchImpl: faultFetchImpl } : {}),
  createAccountsFor: (envPassword) => createAccounts({ store: accountsFile(accountsFilePath), envPassword }),
  updateChecker,
  onSaveConfig: (nextConfig) => writeJsonFile(configFilePath, nextConfig),
  onSaveSecrets: (updates) => writeEnvFile(envFilePath, updates),
  onEventsChange: (events) => writeJsonFile(eventsFilePath, events),
  onCooldownsChange: (cooldowns) => writeJsonFile(cooldownsFilePath, cooldowns || {}),
  onCapacityChange: (cap) => writeJsonFile(capacityFilePath, cap || {}),
});

server.listen(port, host, () => {
  console.log(`[subswitch] v${APP_VERSION} listening on http://${host}:${port}`);
  console.log(`[subswitch] Dashboard: http://${host}:${port}/`);
  console.log(`[subswitch] OpenAI endpoint: http://${host}:${port}/v1`);
  if (migrated) console.log(`[subswitch] Migrated legacy .env settings into ${configFilePath}`);
  else if (created) console.log(`[subswitch] Created default config at ${configFilePath}`);
  for (const lane of config.lanes) {
    const tag = lane.isDefault ? ' [default]' : '';
    console.log(`[subswitch] Route "${lane.id}" (${lane.label})${tag}: ${lane.models.join(' -> ') || '(no models)'}`);
  }
});

const drainTimeoutMs = Math.max(500, Number(mergedEnv.DRAIN_TIMEOUT_MS || 10_000));
for (const sig of ['SIGTERM', 'SIGINT']) {
  process.on(sig, () => {
    console.log(`[subswitch] Received ${sig}, draining (timeout=${drainTimeoutMs}ms)...`);
    void gracefulShutdown({ drainTimeoutMs }).finally(() => process.exit(0));
  });
}
