/**
 * SUB/SWITCH entrypoint.
 * Loads environment secrets, migrates or reads data/config.json, restores
 * persisted events/cooldowns, optionally starts the opt-in update checker,
 * and launches the zero-dependency HTTP proxy and dashboard server.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  readEnvFile,
  writeEnvFile,
  readJsonFile,
  writeJsonFile,
  loadOrMigrateConfig,
} from './config.mjs';
import { createSwitchProxy } from './proxy.mjs';
import { createUpdateChecker } from './updates.mjs';
import { validateConfig } from './validate.mjs';
import { replayJsonlRecords } from './replay.mjs';
import { buildTrustBoundaryReport, verifyAuditLogFile } from './security.mjs';
import { createFaultInjectingFetch, FAULT_MODES } from './faults.mjs';

const APP_VERSION = '3.5.0';

const envFilePath = path.resolve(process.env.ENV_FILE_PATH || '.env');
const configFilePath = path.resolve(process.env.CONFIG_FILE_PATH || './data/config.json');
const eventsFilePath = path.resolve(process.env.EVENTS_FILE_PATH || './data/events.json');
const cooldownsFilePath = path.resolve(process.env.COOLDOWNS_FILE_PATH || './data/cooldowns.json');

const fileEnv = readEnvFile(envFilePath);
const mergedEnv = { ...process.env, ...fileEnv };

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
  if (result.ok) {
    const _lanesN = Array.isArray(candidate.lanes) ? candidate.lanes.length : 0;
    const _provsN = Array.isArray(candidate.providers) ? candidate.providers.length : 0;
    console.log(`[check] Summary: Ready with ${_lanesN} route(s) and ${_provsN} provider(s) (${result.warnings.length} warning(s)).`);
    console.log(`[check] OK: ${configFilePath} (${result.warnings.length} warning(s))`);
    process.exit(0);
  }
  console.error(`[check] FAILED: ${result.errors.length} error(s), ${result.warnings.length} warning(s)`);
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
    process.exit(1);
  }
  const rawCfg = readJsonFile(configFilePath, null);
  const candidate = rawCfg ?? loadOrMigrateConfig({ configFilePath, fileEnv, dryRun: true }).config;
  const asJson = process.argv.includes('--json');
  const jsonlText = fs.readFileSync(absReplay, 'utf8');
  const summary = replayJsonlRecords(candidate, jsonlText);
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
        contextFloor: r.contextFloor,
        firstReadyCandidate: r.firstReadyCandidate,
      }));
    }
  } else {
    for (const r of summary.results) {
      const tag = (r.channelMatch && r.decisionMatch) ? 'MATCH' : 'DIFF ';
      const exp = r.expectedChannel ? ` (expected=${r.expectedChannel})` : '';
      const floor = r.contextFloor !== null ? ` floor=${r.contextFloor}` : '';
      console.log(`[replay] ${tag} line=${r.line} channel=${r.channel || '-'} by=${r.matchedBy}${exp}${floor} first=${r.firstReadyCandidate || '-'} decisionMatch=${r.decisionMatch}`);
    }
    console.log(`[replay] ${summary.total} request(s): ${summary.matched} matched, ${summary.mismatched} mismatched, ${summary.skippedInvalid} invalid`);
  }
  process.exit(summary.mismatched === 0 ? 0 : 1);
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
  proxyApiKey: mergedEnv.PROXY_API_KEY || '',
  adminPassword: mergedEnv.ADMIN_PASSWORD || '',
  port,
  auditFilePath: mergedEnv.AUDIT_LOG_PATH || '',
  idempotencyFilePath: mergedEnv.IDEMPOTENCY_LEDGER_PATH || '',
  toolLedgerFilePath: mergedEnv.TOOL_LEDGER_PATH || '',
  toolLedgerMaxEntries: Number(mergedEnv.TOOL_LEDGER_MAX_ENTRIES || config.toolLedgerMaxEntries || 2000),
  toolLedgerTtlMs: Number(mergedEnv.TOOL_LEDGER_TTL_MS || config.toolLedgerTtlMs || 3_600_000),
  toolLedgerOrphanThresholdMs: Number(mergedEnv.TOOL_LEDGER_ORPHAN_THRESHOLD_MS || config.toolLedgerOrphanThresholdMs || 120_000),
  admissionLimits: {
    maxGlobal: Number(mergedEnv.MAX_IN_FLIGHT_GLOBAL || 0),
    maxStream: Number(mergedEnv.MAX_IN_FLIGHT_STREAM || 0),
    maxNonStream: Number(mergedEnv.MAX_IN_FLIGHT_NON_STREAM || 0),
    maxPerChannel: Number(mergedEnv.MAX_IN_FLIGHT_PER_CHANNEL || 0),
    maxQueueDepth: Number(mergedEnv.MAX_QUEUE_DEPTH || 0),
    maxQueueWaitMs: Number(mergedEnv.MAX_QUEUE_WAIT_MS || 1000),
  },
  ...(faultFetchImpl ? { fetchImpl: faultFetchImpl } : {}),
  updateChecker,
  onSaveConfig: (nextConfig) => writeJsonFile(configFilePath, nextConfig),
  onSaveSecrets: (updates) => writeEnvFile(envFilePath, updates),
  onEventsChange: (events) => writeJsonFile(eventsFilePath, events),
  onCooldownsChange: (cooldowns) => writeJsonFile(cooldownsFilePath, cooldowns || {}),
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
