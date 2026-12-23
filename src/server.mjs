/**
 * SUB/SWITCH entrypoint.
 * Loads environment secrets, migrates or reads data/config.json, restores
 * persisted events/cooldowns, optionally starts the opt-in update checker,
 * and launches the zero-dependency HTTP proxy and dashboard server.
 */
import fs from 'node:fs';
import path from 'node:path';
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
import { buildTrustBoundaryReport } from './security.mjs';

const APP_VERSION = '2.8.0';

const envFilePath = path.resolve(process.env.ENV_FILE_PATH || '.env');
const configFilePath = path.resolve(process.env.CONFIG_FILE_PATH || './data/config.json');
const eventsFilePath = path.resolve(process.env.EVENTS_FILE_PATH || './data/events.json');
const cooldownsFilePath = path.resolve(process.env.COOLDOWNS_FILE_PATH || './data/cooldowns.json');

const fileEnv = readEnvFile(envFilePath);
const mergedEnv = { ...process.env, ...fileEnv };

const port = Number(mergedEnv.PORT || 8787);
const host = mergedEnv.HOST || '0.0.0.0';

if (process.argv.includes('--check')) {
  const rawCfg = readJsonFile(configFilePath, null);
  const candidate = rawCfg ?? loadOrMigrateConfig({ configFilePath, fileEnv }).config;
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
  if (result.ok) {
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
  const candidate = rawCfg ?? loadOrMigrateConfig({ configFilePath, fileEnv }).config;
  const jsonlText = fs.readFileSync(absReplay, 'utf8');
  const summary = replayJsonlRecords(candidate, jsonlText);
  for (const r of summary.results) {
    const tag = r.channelMatch ? 'MATCH' : 'DIFF ';
    const exp = r.expectedChannel ? ` (expected=${r.expectedChannel})` : '';
    const floor = r.contextFloor !== null ? ` floor=${r.contextFloor}` : '';
    console.log(`[replay] ${tag} line=${r.line} channel=${r.channel || '-'} by=${r.matchedBy}${exp}${floor} first=${r.firstReadyCandidate || '-'}`);
  }
  console.log(`[replay] ${summary.total} request(s): ${summary.matched} matched, ${summary.mismatched} mismatched, ${summary.skippedInvalid} invalid`);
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
  admissionLimits: {
    maxGlobal: Number(mergedEnv.MAX_IN_FLIGHT_GLOBAL || 0),
    maxStream: Number(mergedEnv.MAX_IN_FLIGHT_STREAM || 0),
    maxNonStream: Number(mergedEnv.MAX_IN_FLIGHT_NON_STREAM || 0),
    maxPerChannel: Number(mergedEnv.MAX_IN_FLIGHT_PER_CHANNEL || 0),
    maxQueueDepth: Number(mergedEnv.MAX_QUEUE_DEPTH || 0),
    maxQueueWaitMs: Number(mergedEnv.MAX_QUEUE_WAIT_MS || 1000),
  },
  updateChecker,
  onSaveConfig: (nextConfig) => writeJsonFile(configFilePath, nextConfig),
  onSaveSecrets: (updates) => writeEnvFile(envFilePath, updates),
  onEventsChange: (events) => writeJsonFile(eventsFilePath, events.slice(0, nextMaxEvents())),
  onCooldownsChange: (cooldowns) => writeJsonFile(cooldownsFilePath, cooldowns || {}),
});

/** Clamp retained event history size to a safe range. */
function nextMaxEvents() {
  return Math.min(200, Math.max(20, Number(config.maxEvents || 80)));
}

server.listen(port, host, () => {
  console.log(`[subswitch] v${APP_VERSION} listening on http://${host}:${port}`);
  console.log(`[subswitch] Dashboard: http://${host}:${port}/health`);
  console.log(`[subswitch] OpenAI endpoint: http://${host}:${port}/v1`);
  if (migrated) console.log(`[subswitch] Migrated legacy .env settings into ${configFilePath}`);
  else if (created) console.log(`[subswitch] Created default config at ${configFilePath}`);
  for (const lane of config.lanes) {
    const tag = lane.isDefault ? ' [default]' : '';
    console.log(`[subswitch] Lane "${lane.id}" (${lane.label})${tag}: ${lane.models.join(' -> ') || '(no models)'}`);
  }
});

const drainTimeoutMs = Math.max(500, Number(mergedEnv.DRAIN_TIMEOUT_MS || 10_000));
for (const sig of ['SIGTERM', 'SIGINT']) {
  process.on(sig, () => {
    console.log(`[subswitch] Received ${sig}, draining (timeout=${drainTimeoutMs}ms)...`);
    void gracefulShutdown({ drainTimeoutMs }).finally(() => process.exit(0));
  });
}
