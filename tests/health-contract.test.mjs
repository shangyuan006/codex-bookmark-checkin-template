import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { buildCurrentPlan, loadCurrentPlan } from "../src/current-plan.mjs";
import { powershellExecutable } from "./helpers/powershell.mjs";
import { collectHealthProbes } from "../src/health-probes.mjs";

test('aggregated health probes isolate synchronous and asynchronous failures without leaking details', async () => {
  const result = await collectHealthProbes('fixture', {
    currentPlan: () => { throw new Error('PRIVATE_PATH'); },
    runtimeIntegrity: async () => ({ ok: true }),
    configValidation: async () => { throw new Error('PRIVATE_CONFIG'); },
    ocrModel: () => ({ ok: true, code: 'ocr_model_ready' }),
  });
  assert.equal(result.currentPlan, null);
  assert.equal(result.runtimeIntegrity.ok, true);
  assert.equal(result.configValidation.ok, false);
  assert.equal(result.ocrModel.ok, true);
  assert.doesNotMatch(JSON.stringify(result), /PRIVATE/);
});

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const healthScript = path.join(root, "scripts", "Test-CheckinHealth.ps1");

function quotePowerShell(value) {
  return `'${String(value).replaceAll("'", "''")}'`;
}

function runHealth(fixtureRoot, {
  mockWindowsState = false,
  scheduledTaskState = "Ready",
  triggerIntervalMinutes = 60,
  processQueryFails = false,
  scheduledTaskQueryFails = false,
  runKeyQueryFails = false,
} = {}) {
  const schedulerScript = path.join(root, "scripts", "Start-UserScheduler.ps1");
  const triggers = Array.from({ length: Math.ceil((24 * 60 - (8 * 60 + 5)) / triggerIntervalMinutes) }, (_, index) => {
    const minutes = 8 * 60 + 5 + index * triggerIntervalMinutes;
    const hour = String(Math.floor(minutes / 60)).padStart(2, "0");
    const minute = String(minutes % 60).padStart(2, "0");
    return `[pscustomobject]@{ CimClass = [pscustomobject]@{ CimClassName = 'MSFT_TaskDailyTrigger' }; StartBoundary = '2026-01-01T${hour}:${minute}:00' }`;
  }).join(", ");
  const prelude = mockWindowsState ? [
    scheduledTaskQueryFails
      ? "function Get-ScheduledTask { [CmdletBinding()] param([string]$TaskName) throw 'PRIVATE_TASK_QUERY' }"
      : `function Get-ScheduledTask { [CmdletBinding()] param([string]$TaskName) [pscustomobject]@{ State = ${quotePowerShell(scheduledTaskState)}; Actions = @([pscustomobject]@{ Arguments = ${quotePowerShell(`-NoProfile -File "${schedulerScript}" -Once`)} }); Triggers = @(${triggers}) } }`,
    `function Get-CimInstance { [CmdletBinding()] param([string]$ClassName, [string]$Filter) ${processQueryFails ? "throw 'PRIVATE_PROCESS_QUERY'" : '@()'} }`,
    `function Get-ItemProperty { [CmdletBinding()] param([string]$Path) ${runKeyQueryFails ? "throw 'PRIVATE_RUN_KEY_QUERY'" : '[pscustomobject]@{}'} }`,
  ] : [];
  const command = [
    ...prelude,
    `& ${quotePowerShell(healthScript)} -Root ${quotePowerShell(fixtureRoot)}`,
    "exit $LASTEXITCODE",
  ].join("\r\n");
  const encoded = Buffer.from(command, "utf16le").toString("base64");
  const result = spawnSync(powershellExecutable, [
    "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-EncodedCommand", encoded,
  ], { cwd: root, encoding: "utf8" });
  return {
    exitCode: result.status,
    stdout: result.stdout.trim(),
    stderr: result.stderr.trim(),
    report: result.stdout.trim() ? JSON.parse(result.stdout.trim()) : null,
  };
}

async function createFixture() {
  const fixtureRoot = await fs.mkdtemp(path.join(os.tmpdir(), "bookmark-health-contract-"));
  const configDirectory = path.join(fixtureRoot, "config");
  const dataDirectory = path.join(fixtureRoot, "data");
  const logsDirectory = path.join(fixtureRoot, "logs");
  const automationDirectory = path.join(dataDirectory, "edge-user-data");
  await Promise.all([
    fs.mkdir(configDirectory, { recursive: true }),
    fs.mkdir(logsDirectory, { recursive: true }),
    fs.mkdir(path.join(fixtureRoot, 'src'), { recursive: true }),
    fs.mkdir(automationDirectory, { recursive: true }),
  ]);
  await Promise.all([
    fs.writeFile(path.join(fixtureRoot, 'src/index.mjs'), '// health fixture\n'),
    fs.writeFile(path.join(fixtureRoot, 'package.json'), JSON.stringify({ name: 'health-fixture', version: '1.0.0', dependencies: {} })),
    fs.writeFile(path.join(fixtureRoot, 'package-lock.json'), JSON.stringify({ lockfileVersion: 3,
      packages: { '': { name: 'health-fixture', version: '1.0.0', dependencies: {} } } })),
  ]);
  const bookmarksPath = path.join(fixtureRoot, "Bookmarks");
  const browserExecutable = path.join(fixtureRoot, "msedge.exe");
  await fs.writeFile(bookmarksPath, JSON.stringify({
    roots: {
      bookmark_bar: {
        type: "folder",
        name: "Bookmarks bar",
        children: [{
          type: "folder",
          id: "100",
          name: "Daily",
          children: [{
            type: "folder",
            name: "AI",
            children: [{ type: "url", name: "One", url: "https://one.test/checkin" }],
          }],
        }],
      },
    },
  }), "utf8");
  await Promise.all([
    fs.writeFile(browserExecutable, "", "utf8"),
    fs.writeFile(path.join(automationDirectory, "Local State"), "{}", "utf8"),
    fs.writeFile(path.join(dataDirectory, "site-state.json"), "{}", "utf8"),
    fs.writeFile(path.join(dataDirectory, "scheduler-heartbeat.json"), JSON.stringify({
      phase: "idle",
      updatedAt: new Date().toISOString(),
    }), "utf8"),
  ]);
  const config = {
    browser: "edge",
    browserExecutable,
    browserProcessName: "msedge.exe",
    bookmarksPath,
    automationUserDataDir: automationDirectory,
    nodeExecutable: process.execPath,
    mobileFolderNames: ["Daily"],
    targetFolderNames: ["AI"],
    minimumBookmarkTargetCount: 1,
    schedule: "08:05",
    schedulerTaskName: "HealthContractTest",
    schedulerRunKeyName: "HealthContractTest",
    taskTimeoutMinutes: 1,
    taskRuntimeBufferMinutes: 1,
    taskRunAttempts: 1,
    reauthCheckinRules: {
      "https://one.test": { enabled: true },
    },
    agentrouterAccounts: [
      { origin: "https://one.test", accountId: "github", provider: "GitHub" },
      { origin: "https://one.test", accountId: "linuxdo", provider: "LinuxDO" },
    ],
    notification: { mode: "none" },
  };
  await fs.writeFile(path.join(configDirectory, "config.json"), JSON.stringify(config), "utf8");
  const runId = `${new Date().toLocaleDateString("en-CA", {
    year: "numeric", month: "2-digit", day: "2-digit",
  }).replaceAll("-", "")}-120000`;
  await fs.writeFile(path.join(logsDirectory, "latest.json"), JSON.stringify({
    runId,
    runState: "final",
    plannedTotal: 1,
    processedTotal: 1,
    isComplete: true,
    results: [{
      origin: "https://one.test",
      status: "signed",
      accountResults: [
        { accountId: "github", provider: "GitHub", status: "signed" },
        { accountId: "linuxdo", provider: "LinuxDO", status: "already_signed" },
      ],
    }],
  }), "utf8");
  if (process.platform === 'win32') {
    const command = `. ${quotePowerShell(path.join(root,'scripts/PrivateRuntimePaths.ps1'))}; $c=Get-Content -Raw -LiteralPath ${quotePowerShell(path.join(configDirectory,'config.json'))} | ConvertFrom-Json; [void](Set-CheckinPrivatePermissions ${quotePowerShell(fixtureRoot)} $c)`;
    const result = spawnSync(powershellExecutable,['-NoProfile','-NonInteractive','-EncodedCommand',Buffer.from(command,'utf16le').toString('base64')],{encoding:'utf8',windowsHide:true});
    assert.equal(result.status,0,result.stderr);
  }
  return fixtureRoot;
}

test("current plan keeps Agent Router accounts nested under one planned bookmark target", () => {
  const current = buildCurrentPlan({
    targets: [
      { origin: "https://router.test" },
      { origin: "https://other.test" },
    ],
  }, {
    reauthCheckinRules: {
      "https://router.test": { enabled: true },
    },
    agentrouterAccounts: [
      { origin: "https://router.test", accountId: "github", provider: "GitHub" },
      { origin: "https://router.test", accountId: "Linux.DO", provider: "LinuxDO" },
    ],
  });

  assert.equal(current.targetCount, 2);
  assert.deepEqual(current.identities, [
    "https://other.test",
    "https://router.test",
  ]);
  assert.equal(current.accountGroupCount, 1);
  assert.equal(current.accountIdentityCount, 2);
  assert.deepEqual(current.accountGroups, [{
    origin: "https://router.test",
    identities: [
      "https://router.test#account=github",
      "https://router.test#account=linux-do",
    ],
    accounts: [
      { identity: "https://router.test#account=github", provider: "GitHub" },
      { identity: "https://router.test#account=linux-do", provider: "LinuxDO" },
    ],
  }]);
});

test("current plan rejects duplicate account identities", () => {
  assert.throws(() => buildCurrentPlan({
    targets: [{ origin: "https://router.test" }],
  }, {
    reauthCheckinRules: { "https://router.test": { enabled: true } },
    agentrouterAccounts: [
      { origin: "https://router.test", accountId: "github" },
      { origin: "https://router.test", accountId: "github" },
    ],
  }), /duplicate accountKey/);
});

test("current plan includes the runner's default nested reauth account", () => {
  const current = buildCurrentPlan({
    targets: [{ origin: "https://router.test" }],
  }, {
    reauthCheckinRules: { "https://router.test": { enabled: true, provider: "GitHub" } },
    agentrouterAccounts: [],
  });

  assert.equal(current.targetCount, 1);
  assert.deepEqual(current.accountGroups, [{
    origin: "https://router.test",
    identities: ["https://router.test#account=default"],
    accounts: [{ identity: "https://router.test#account=default", provider: "GitHub" }],
  }]);
});

test("health contract returns exit 2 when setup is missing", async (context) => {
  const fixtureRoot = await fs.mkdtemp(path.join(os.tmpdir(), "bookmark-health-missing-"));
  context.after(() => fs.rm(fixtureRoot, { recursive: true, force: true }));
  const result = runHealth(fixtureRoot);

  assert.equal(result.exitCode, 2, result.stderr);
  assert.equal(result.report.schemaVersion, 1);
  assert.equal(result.report.healthy, false);
  assert.equal(result.report.reason, "not_initialized");
  assert.deepEqual(result.report.failedChecks, ["configPresent"]);
  assert.ok(Number.isFinite(Date.parse(result.report.checkedAt)));
});

test("health contract reports unreadable config without exposing the exception", async (context) => {
  const fixtureRoot = await fs.mkdtemp(path.join(os.tmpdir(), "bookmark-health-error-"));
  context.after(() => fs.rm(fixtureRoot, { recursive: true, force: true }));
  await fs.mkdir(path.join(fixtureRoot, "config"), { recursive: true });
  await fs.writeFile(path.join(fixtureRoot, "config", "config.json"), "{PRIVATE_INVALID_CONFIG", "utf8");
  const result = runHealth(fixtureRoot);

  assert.equal(result.exitCode, 2, result.stderr);
  assert.equal(result.report.schemaVersion, 1);
  assert.equal(result.report.reason, "config_unreadable");
  assert.deepEqual(result.report.failedChecks, ["configReadable", "runtimeConfigValid"]);
  assert.equal(result.report.configValidation.issues[0].code, 'config_unreadable');
  assert.equal(Object.hasOwn(result.report, "error"), false);
  assert.doesNotMatch(result.stdout + result.stderr, /PRIVATE_INVALID_CONFIG/);
});

for (const value of ['null', '[]', '[{}]', '"PRIVATE_CONFIG"', '42', 'true']) {
  test('health contract rejects a non-object configuration root: ' + value.replace(/PRIVATE_CONFIG/, 'string'), async t => {
    const fixtureRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'health-invalid-root-'));
    t.after(() => fs.rm(fixtureRoot, { recursive: true, force: true }));
    await fs.mkdir(path.join(fixtureRoot, 'config'));
    await fs.writeFile(path.join(fixtureRoot, 'config/config.json'), value);
    const result = runHealth(fixtureRoot);
    assert.equal(result.exitCode, 2, result.stderr);
    assert.equal(result.report.reason, 'config_unreadable');
    assert.doesNotMatch(result.stdout + result.stderr, /PRIVATE_CONFIG/);
  });
}

test('health CLI starts its diagnostic script even with damaged configuration', async t => {
  const fixtureRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'health-cli-bootstrap-'));
  t.after(() => fs.rm(fixtureRoot, { recursive: true, force: true }));
  for (const directory of ['src', 'scripts', 'config']) await fs.mkdir(path.join(fixtureRoot, directory));
  await fs.copyFile(path.join(root, 'src/health-cli.mjs'), path.join(fixtureRoot, 'src/health-cli.mjs'));
  await fs.writeFile(path.join(fixtureRoot, 'config/config.json'), '{PRIVATE_INVALID_CONFIG');
  await fs.writeFile(path.join(fixtureRoot, 'scripts/Test-CheckinHealth.ps1'),
    `'{"schemaVersion":1,"healthy":false,"reason":"config_unreadable"}'\nexit 2\n`);
  const result = spawnSync(process.execPath, [path.join(fixtureRoot, 'src/health-cli.mjs')],
    { cwd: fixtureRoot, encoding: 'utf8', windowsHide: true });
  assert.equal(result.status, 2, result.stderr);
  assert.equal(JSON.parse(result.stdout.trim()).reason, 'config_unreadable');
  assert.doesNotMatch(result.stdout + result.stderr, /PRIVATE_INVALID_CONFIG/);
});

test("health contract returns exit 0 only for today's complete result matching the active Edge bookmark plan", async (context) => {
  const fixtureRoot = await createFixture();
  context.after(() => fs.rm(fixtureRoot, { recursive: true, force: true }));
  const result = runHealth(fixtureRoot, { mockWindowsState: true });

  assert.equal(result.exitCode, 0, `${result.stdout}\n${result.stderr}`);
  assert.equal(result.report.schemaVersion, 1);
  assert.equal(result.report.healthy, true);
  assert.equal(result.report.reason, "ok");
  assert.deepEqual(result.report.failedChecks, []);
  assert.equal(result.report.browser, "edge");
  assert.equal(result.report.browserProcessName, "msedge.exe");
  assert.equal(result.report.currentPlanMatchesLatest, true);
  assert.equal(result.report.currentPlannedTotal, 1);
  assert.equal(result.report.latestPlannedTotal, 1);
  assert.equal(result.report.currentAccountIdentityCount, 2);
  assert.equal(result.report.latestAccountIdentityCount, 2);
  assert.equal(result.report.checks.latestRunToday, true);
  assert.equal(result.report.checks.latestResultComplete, true);
  assert.equal(result.report.checks.latestAccountResultsConfirmed, true);
  assert.equal(result.report.checks.latestResultConfirmed, true);
  assert.equal(result.report.checks.runtimeIntegrityValid, true);
  assert.equal(result.report.runtimeIntegrity.baseline.status, 'absent');
});

for (const triggerIntervalMinutes of [30, 60]) {
  test(`health validates a paused task's ${triggerIntervalMinutes}-minute triggers independently of readiness`, async context => {
    const fixtureRoot = await createFixture();
    context.after(() => fs.rm(fixtureRoot, { recursive: true, force: true }));
    const configPath = path.join(fixtureRoot, "config", "config.json");
    const config = JSON.parse(await fs.readFile(configPath, "utf8"));
    config.schedulerProbeIntervalMinutes = 30;
    await fs.writeFile(configPath, JSON.stringify(config), "utf8");

    const result = runHealth(fixtureRoot, {
      mockWindowsState: true,
      scheduledTaskState: "Disabled",
      triggerIntervalMinutes,
    });
    const frequencyValid = triggerIntervalMinutes === 30;
    assert.equal(result.exitCode, 2, result.stderr);
    assert.equal(result.report.schedulerStatus, "paused");
    assert.equal(result.report.schedulerMode, "windows_task_disabled");
    assert.equal(result.report.scheduledTaskEnabled, false);
    assert.equal(result.report.checks.schedulerReady, false);
    assert.equal(result.report.schedulerProcessCount, 0);
    assert.equal(result.report.watchdogProcessCount, 0);
    assert.equal(result.report.schedulerExpectedProbeIntervalMinutes, 30);
    assert.equal(result.report.schedulerTaskTriggerFrequencyValid, frequencyValid);
    assert.equal(result.report.checks.schedulerTaskTriggerFrequencyValid, frequencyValid);
    assert.deepEqual(result.report.failedChecks, [
      "schedulerReady",
      "schedulerUnique",
      ...(!frequencyValid ? ["schedulerTaskTriggerFrequencyValid"] : []),
      "schedulerHeartbeatFresh",
    ]);
  });
}

test('an explicitly expected pause is healthy without enabling the task or requiring a heartbeat', async context => {
  const fixtureRoot = await createFixture();
  context.after(() => fs.rm(fixtureRoot, { recursive: true, force: true }));
  const configPath = path.join(fixtureRoot, 'config/config.json');
  const config = JSON.parse(await fs.readFile(configPath, 'utf8'));
  config.schedulerExpectedState = 'paused';
  await fs.writeFile(configPath, JSON.stringify(config));
  await fs.unlink(path.join(fixtureRoot, 'data/scheduler-heartbeat.json'));
  const result = runHealth(fixtureRoot, { mockWindowsState: true, scheduledTaskState: 'Disabled' });
  assert.equal(result.exitCode, 0, result.stdout + result.stderr);
  assert.equal(result.report.schedulerPauseConfirmed, true);
  assert.equal(result.report.schedulerExpectedState, 'paused');
  assert.equal(result.report.schedulerStatus, 'paused');
  assert.equal(result.report.scheduledTaskEnabled, false);
  assert.deepEqual(result.report.failedChecks, []);
});

test('an expected pause does not hide an enabled task or broken trigger configuration', async context => {
  const fixtureRoot = await createFixture();
  context.after(() => fs.rm(fixtureRoot, { recursive: true, force: true }));
  const configPath = path.join(fixtureRoot, 'config/config.json');
  const config = JSON.parse(await fs.readFile(configPath, 'utf8'));
  config.schedulerExpectedState = 'paused';
  config.schedulerProbeIntervalMinutes = 30;
  await fs.writeFile(configPath, JSON.stringify(config));
  for (const scheduledTaskState of ['Ready', 'Disabled']) {
    const result = runHealth(fixtureRoot, { mockWindowsState: true, scheduledTaskState, triggerIntervalMinutes: 60 });
    assert.equal(result.exitCode, 2);
    assert.ok(result.report.failedChecks.includes('schedulerTaskTriggerFrequencyValid'));
    if (scheduledTaskState === 'Ready') assert.ok(result.report.failedChecks.includes('schedulerReady'));
  }
});

for (const source of ['process', 'task', 'run_key']) {
  test(`unavailable ${source} inventory preserves the rest of the health report without leaking errors`, async context => {
    const fixtureRoot = await createFixture();
    context.after(() => fs.rm(fixtureRoot, { recursive: true, force: true }));
    const result = runHealth(fixtureRoot, { mockWindowsState: true,
      processQueryFails: source === 'process', scheduledTaskQueryFails: source === 'task', runKeyQueryFails: source === 'run_key' });
    assert.equal(result.exitCode, 3, result.stdout + result.stderr);
    assert.equal(result.report.reason, 'checks_unavailable');
    assert.equal(result.report.schedulerStatus, 'unknown');
    assert.equal(result.report.latestBusinessComplete, true);
    assert.equal(result.report.checks.schedulerReady, null);
    assert.equal(result.report.checks.latestResultConfirmed, true);
    assert.ok(result.report.unavailableChecks.includes({ process: 'schedulerProcessQueryAvailable',
      task: 'schedulerTaskQueryAvailable', run_key: 'schedulerRunKeyQueryAvailable' }[source]));
    assert.doesNotMatch(result.stdout + result.stderr, /PRIVATE_/);
  });
}

test('an expected pause remains unconfirmed when the registry startup query is denied', async context => {
  const fixtureRoot = await createFixture();
  context.after(() => fs.rm(fixtureRoot, { recursive: true, force: true }));
  const configPath = path.join(fixtureRoot, 'config/config.json');
  const config = JSON.parse(await fs.readFile(configPath, 'utf8'));
  config.schedulerExpectedState = 'paused';
  await fs.writeFile(configPath, JSON.stringify(config));
  const result = runHealth(fixtureRoot, { mockWindowsState: true, scheduledTaskState: 'Disabled', runKeyQueryFails: true });
  assert.equal(result.exitCode, 3, result.stdout + result.stderr);
  assert.equal(result.report.schedulerPauseConfirmed, false);
  assert.equal(result.report.checks.schedulerReady, null);
  assert.equal(result.report.checks.schedulerHeartbeatFresh, null);
  assert.deepEqual(result.report.failedChecks, []);
  assert.ok(result.report.warnings.includes('scheduler_run_key_query_unavailable'));
});

test('health rejects inconsistent installed runtime dependencies', async context => {
  const fixtureRoot = await createFixture();
  context.after(() => fs.rm(fixtureRoot, { recursive: true, force: true }));
  const manifestPath = path.join(fixtureRoot, 'package.json');
  const manifest = JSON.parse(await fs.readFile(manifestPath, 'utf8'));
  manifest.dependencies = { 'missing-runtime': '1.0.0' };
  await fs.writeFile(manifestPath, JSON.stringify(manifest));
  const result = runHealth(fixtureRoot, { mockWindowsState: true });
  assert.equal(result.exitCode, 2, result.stderr);
  assert.equal(result.report.checks.runtimeIntegrityReadable, true);
  assert.equal(result.report.checks.runtimeIntegrityValid, false);
  assert.ok(result.report.failedChecks.includes('runtimeIntegrityValid'));
});

test("health treats today's explicitly abandoned unresolved target as confirmed", async (context) => {
  const fixtureRoot = await createFixture();
  context.after(() => fs.rm(fixtureRoot, { recursive: true, force: true }));
  const latestPath = path.join(fixtureRoot, "logs", "latest.json");
  const latest = JSON.parse(await fs.readFile(latestPath, "utf8"));
  latest.results[0].status = "login_required";
  latest.results[0].accountResults[1].status = "login_required";
  await fs.writeFile(latestPath, JSON.stringify(latest), "utf8");

  const today = new Date().toLocaleDateString("en-CA", {
    year: "numeric", month: "2-digit", day: "2-digit",
  }).replaceAll("-", "");
  const abandonmentPath = path.join(fixtureRoot, "tmp", "manual-abandon.json");
  await fs.mkdir(path.dirname(abandonmentPath), { recursive: true });
  await fs.writeFile(abandonmentPath, JSON.stringify({
    schemaVersion: 1,
    date: today,
    origins: ["https://one.test"],
  }), "utf8");

  const abandoned = runHealth(fixtureRoot, { mockWindowsState: true });
  assert.equal(abandoned.exitCode, 0, `${abandoned.stdout}\n${abandoned.stderr}`);
  assert.equal(abandoned.report.latestProblemCount, 0);
  assert.equal(abandoned.report.latestAccountProblemCount, 0);
  assert.equal(abandoned.report.latestAbandonedCount, 1);
  assert.equal(abandoned.report.checks.latestResultConfirmed, true);

  await fs.writeFile(abandonmentPath, JSON.stringify({
    schemaVersion: 1,
    date: "20000101",
    origins: ["https://one.test"],
  }), "utf8");
  const stale = runHealth(fixtureRoot, { mockWindowsState: true });
  assert.equal(stale.exitCode, 2, stale.stderr);
  assert.equal(stale.report.latestProblemCount, 1);
  assert.equal(stale.report.latestAccountProblemCount, 1);
  assert.equal(stale.report.latestAbandonedCount, 0);
  assert.equal(stale.report.checks.latestResultConfirmed, false);
});

test("health contract returns exit 2 when the latest result no longer matches bookmarks", async (context) => {
  const fixtureRoot = await createFixture();
  context.after(() => fs.rm(fixtureRoot, { recursive: true, force: true }));
  const latestPath = path.join(fixtureRoot, "logs", "latest.json");
  const latest = JSON.parse(await fs.readFile(latestPath, "utf8"));
  latest.results = [{ origin: "https://removed.test", status: "signed" }];
  await fs.writeFile(latestPath, JSON.stringify(latest), "utf8");
  const result = runHealth(fixtureRoot, { mockWindowsState: true });

  assert.equal(result.exitCode, 2, result.stderr);
  assert.equal(result.report.reason, "checks_failed");
  assert.equal(result.report.currentPlanMatchesLatest, false);
  assert.ok(result.report.failedChecks.includes("latestMatchesCurrentPlan"));
  assert.ok(result.report.failedChecks.includes("latestResultConfirmed"));
});

test("health contract rejects a missing nested Agent Router account result", async (context) => {
  const fixtureRoot = await createFixture();
  context.after(() => fs.rm(fixtureRoot, { recursive: true, force: true }));
  const latestPath = path.join(fixtureRoot, "logs", "latest.json");
  const latest = JSON.parse(await fs.readFile(latestPath, "utf8"));
  latest.results[0].accountResults.pop();
  await fs.writeFile(latestPath, JSON.stringify(latest), "utf8");
  const result = runHealth(fixtureRoot, { mockWindowsState: true });

  assert.equal(result.exitCode, 2, result.stderr);
  assert.equal(result.report.currentPlannedTotal, 1);
  assert.equal(result.report.currentPlanMatchesLatest, false);
  assert.equal(result.report.checks.latestAccountResultsConfirmed, false);
  assert.ok(result.report.failedChecks.includes("latestMatchesCurrentPlan"));
  assert.ok(result.report.failedChecks.includes("latestAccountResultsConfirmed"));
});

test("health contract rejects a top-level status inconsistent with nested accounts", async (context) => {
  const fixtureRoot = await createFixture();
  context.after(() => fs.rm(fixtureRoot, { recursive: true, force: true }));
  const latestPath = path.join(fixtureRoot, "logs", "latest.json");
  const latest = JSON.parse(await fs.readFile(latestPath, "utf8"));
  latest.results[0].status = "already_signed";
  await fs.writeFile(latestPath, JSON.stringify(latest), "utf8");
  const result = runHealth(fixtureRoot, { mockWindowsState: true });

  assert.equal(result.exitCode, 2, result.stderr);
  assert.equal(result.report.latestProblemCount, 0);
  assert.equal(result.report.latestAccountAggregateMismatchCount, 1);
  assert.equal(result.report.currentPlanMatchesLatest, false);
  assert.equal(result.report.checks.latestAccountResultsConfirmed, false);
});

test("health contract rejects a nested account result from a different OAuth provider", async (context) => {
  const fixtureRoot = await createFixture();
  context.after(() => fs.rm(fixtureRoot, { recursive: true, force: true }));
  const latestPath = path.join(fixtureRoot, "logs", "latest.json");
  const latest = JSON.parse(await fs.readFile(latestPath, "utf8"));
  latest.results[0].accountResults[0].provider = "LinuxDO";
  await fs.writeFile(latestPath, JSON.stringify(latest), "utf8");

  const result = runHealth(fixtureRoot, { mockWindowsState: true });
  assert.equal(result.exitCode, 2, result.stderr);
  assert.equal(result.report.latestAccountPlanMismatchCount, 1);
  assert.equal(result.report.currentPlanMatchesLatest, false);
  assert.equal(result.report.checks.latestAccountResultsConfirmed, false);
});

test("health contract rejects a result URL masquerading as a canonical origin", async (context) => {
  const fixtureRoot = await createFixture();
  context.after(() => fs.rm(fixtureRoot, { recursive: true, force: true }));
  const latestPath = path.join(fixtureRoot, "logs", "latest.json");
  const latest = JSON.parse(await fs.readFile(latestPath, "utf8"));
  latest.results[0].origin = "https://one.test/private?account=github";
  await fs.writeFile(latestPath, JSON.stringify(latest), "utf8");

  const result = runHealth(fixtureRoot, { mockWindowsState: true });
  assert.equal(result.exitCode, 2, result.stderr);
  assert.equal(result.report.currentPlanMatchesLatest, false);
  assert.equal(result.report.checks.latestMatchesCurrentPlan, false);
  assert.equal(result.report.checks.latestAccountResultsConfirmed, false);
});

test("health rejects nested account results left after reauth is removed", async (context) => {
  const fixtureRoot = await createFixture();
  context.after(() => fs.rm(fixtureRoot, { recursive: true, force: true }));
  const configPath = path.join(fixtureRoot, "config", "config.json");
  const config = JSON.parse(await fs.readFile(configPath, "utf8"));
  config.reauthCheckinRules = {};
  await fs.writeFile(configPath, JSON.stringify(config), "utf8");

  const result = runHealth(fixtureRoot, { mockWindowsState: true });
  assert.equal(result.exitCode, 2, result.stderr);
  assert.equal(result.report.currentAccountIdentityCount, 0);
  assert.equal(result.report.latestAccountIdentityCount, 2);
  assert.equal(result.report.currentPlanMatchesLatest, false);
  assert.equal(result.report.checks.latestAccountResultsConfirmed, false);
  assert.ok(result.report.failedChecks.includes("latestMatchesCurrentPlan"));
});

test("health rejects accountResults on an ordinary target even when the array is empty", async (context) => {
  const fixtureRoot = await createFixture();
  context.after(() => fs.rm(fixtureRoot, { recursive: true, force: true }));
  const configPath = path.join(fixtureRoot, "config", "config.json");
  const config = JSON.parse(await fs.readFile(configPath, "utf8"));
  config.configuredTargets = [{
    title: "Plain",
    url: "https://plain.test/checkin",
    folderName: "AI",
  }];
  await fs.writeFile(configPath, JSON.stringify(config), "utf8");

  const latestPath = path.join(fixtureRoot, "logs", "latest.json");
  const latest = JSON.parse(await fs.readFile(latestPath, "utf8"));
  latest.plannedTotal = 2;
  latest.processedTotal = 2;
  latest.results.push({
    origin: "https://plain.test",
    status: "signed",
    accountResults: [],
  });
  await fs.writeFile(latestPath, JSON.stringify(latest), "utf8");

  const result = runHealth(fixtureRoot, { mockWindowsState: true });
  assert.equal(result.exitCode, 2, result.stderr);
  assert.equal(result.report.currentPlannedTotal, 2);
  assert.equal(result.report.latestPlannedTotal, 2);
  assert.equal(result.report.latestAccountProblemCount, 0);
  assert.equal(result.report.currentPlanMatchesLatest, false);
  assert.equal(result.report.checks.latestAccountResultsConfirmed, false);
});

test("health rejects duplicate top-level results even when identities deduplicate", async (context) => {
  const fixtureRoot = await createFixture();
  context.after(() => fs.rm(fixtureRoot, { recursive: true, force: true }));
  const latestPath = path.join(fixtureRoot, "logs", "latest.json");
  const latest = JSON.parse(await fs.readFile(latestPath, "utf8"));
  latest.results.push(structuredClone(latest.results[0]));
  await fs.writeFile(latestPath, JSON.stringify(latest), "utf8");

  const result = runHealth(fixtureRoot, { mockWindowsState: true });
  assert.equal(result.exitCode, 2, result.stderr);
  assert.equal(result.report.checks.latestResultComplete, false);
  assert.equal(result.report.checks.latestMatchesCurrentPlan, false);
  assert.equal(result.report.checks.latestResultConfirmed, false);
});

test("health validates every required bookmark source and accepts an independent backup", async (context) => {
  const fixtureRoot = await createFixture();
  context.after(() => fs.rm(fixtureRoot, { recursive: true, force: true }));
  const secondPath = path.join(fixtureRoot, "SecondBookmarks");
  await fs.writeFile(`${secondPath}.bak`, JSON.stringify({
    roots: {
      bookmark_bar: {
        type: "folder",
        name: "Second Root",
        children: [{
          type: "folder",
          id: "200",
          name: "Second Daily",
          children: [{ type: "url", name: "Two", url: "https://two.test/checkin" }],
        }],
      },
    },
  }), "utf8");

  const configPath = path.join(fixtureRoot, "config", "config.json");
  const config = JSON.parse(await fs.readFile(configPath, "utf8"));
  config.additionalBookmarkSources = [{
    name: "Second",
    path: secondPath,
    mobileFolderNames: ["Second Root"],
    targetFolderNames: ["Second Daily"],
  }, {
    name: "Optional",
    path: path.join(fixtureRoot, "OptionalMissing"),
    optional: true,
    mobileFolderNames: ["Optional Root"],
    targetFolderNames: ["Optional Daily"],
  }];
  await fs.writeFile(configPath, JSON.stringify(config), "utf8");

  const latestPath = path.join(fixtureRoot, "logs", "latest.json");
  const latest = JSON.parse(await fs.readFile(latestPath, "utf8"));
  latest.plannedTotal = 2;
  latest.processedTotal = 2;
  latest.results.push({ origin: "https://two.test", status: "already_signed" });
  await fs.writeFile(latestPath, JSON.stringify(latest), "utf8");

  const directPlan = await loadCurrentPlan(fixtureRoot);
  assert.equal(directPlan.targetCount, 2);
  const healthy = runHealth(fixtureRoot, { mockWindowsState: true });
  assert.equal(healthy.exitCode, 0, `${healthy.stdout}\n${healthy.stderr}`);
  assert.equal(healthy.report.checks.bookmarksReadable, true);

  await fs.unlink(`${secondPath}.bak`);
  const missingRequired = runHealth(fixtureRoot, { mockWindowsState: true });
  assert.equal(missingRequired.exitCode, 2, missingRequired.stderr);
  assert.equal(missingRequired.report.checks.bookmarksReadable, false);
  assert.ok(missingRequired.report.failedChecks.includes("bookmarksReadable"));
});

test("health accepts bookmarksPath source arrays with per-source scope", async (context) => {
  const fixtureRoot = await createFixture();
  context.after(() => fs.rm(fixtureRoot, { recursive: true, force: true }));
  const configPath = path.join(fixtureRoot, "config", "config.json");
  const config = JSON.parse(await fs.readFile(configPath, "utf8"));
  const primaryPath = config.bookmarksPath;
  const secondPath = path.join(fixtureRoot, "ArraySecondBookmarks");
  await fs.writeFile(`${secondPath}.bak`, JSON.stringify({
    roots: {
      bookmark_bar: {
        type: "folder",
        name: "Array Root",
        children: [{
          type: "folder",
          id: "300",
          name: "Array Daily",
          children: [{ type: "url", name: "Array", url: "https://array.test/checkin" }],
        }],
      },
    },
  }), "utf8");
  config.bookmarksPath = [{
    name: "Primary",
    path: primaryPath,
    mobileFolderNames: ["Daily"],
    targetFolderNames: ["AI"],
  }, {
    name: "Second",
    path: secondPath,
    mobileFolderNames: ["Array Root"],
    targetFolderNames: ["Array Daily"],
  }, {
    name: "Optional",
    path: path.join(fixtureRoot, "ArrayOptionalMissing"),
    optional: true,
    mobileFolderNames: ["Optional Root"],
    targetFolderNames: ["Optional Daily"],
  }];
  config.additionalBookmarkSources = [];
  await fs.writeFile(configPath, JSON.stringify(config), "utf8");

  const latestPath = path.join(fixtureRoot, "logs", "latest.json");
  const latest = JSON.parse(await fs.readFile(latestPath, "utf8"));
  latest.plannedTotal = 2;
  latest.processedTotal = 2;
  latest.results.push({ origin: "https://array.test", status: "already_signed" });
  await fs.writeFile(latestPath, JSON.stringify(latest), "utf8");

  const result = runHealth(fixtureRoot, { mockWindowsState: true });
  assert.equal(result.exitCode, 0, `${result.stdout}\n${result.stderr}`);
  assert.equal(result.report.checks.bookmarksReadable, true);
  assert.equal(result.report.currentPlannedTotal, 2);
});

test("health implementation keeps the runtime budget and browser-neutral contract", async () => {
  const [source, packageJson] = await Promise.all([
    fs.readFile(healthScript, "utf8"),
    fs.readFile(path.join(root, "package.json"), "utf8").then(JSON.parse),
  ]);
  assert.match(source, /TaskRuntimeBudget\.ps1/);
  assert.match(source, /Get-CheckinTaskRuntimeBudgetMinutes/);
  assert.match(source, /browserExecutable/);
  assert.match(source, /browserProcessName/);
  assert.doesNotMatch(source, /chromeExecutablePresent/);
  assert.doesNotMatch(source, /SHA256\]::HashData/);
  assert.match(source, /windows_task_disabled/);
  assert.match(source, /schedulerStatus/);
  assert.equal(packageJson.scripts.health, "node src/health-cli.mjs");
});
