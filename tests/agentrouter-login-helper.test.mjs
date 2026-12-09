import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { powershellExecutable } from "./helpers/powershell.mjs";

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const helperPath = path.join(root, "scripts", "AgentRouterAccount.ps1");
const openPath = path.join(root, "scripts", "Open-AgentRouterLogin.ps1");
const closePath = path.join(root, "scripts", "Close-AgentRouterLogin.ps1");
const completePath = path.join(root, "scripts", "Complete-AgentRouterLogin.ps1");
const providerRefreshPath = path.join(root, "scripts", "Refresh-AgentRouterProviderSession.ps1");
const runnerPath = path.join(root, "scripts", "Run-Checkin.ps1");
const indexPath = path.join(root, "src", "index.mjs");
const manualPath = path.join(root, "scripts", "Open-ManualLogin.ps1");
const nativeLauncherPath = path.join(root, "scripts", "Open-PlainLoginChrome.ps1");
const turnstileExperimentPath = path.join(root, "scripts", "Test-AgentRouterLinuxDoTurnstile.ps1");
const schedulerPath = path.join(root, "scripts", "Start-UserScheduler.ps1");

function quotePowerShell(value) {
  return `'${String(value).replaceAll("'", "''")}'`;
}

async function preparePresenceFixture(scriptsDirectory, sourceDirectory) {
  await Promise.all([
    ...["ManualInteraction.ps1", "ManualVerification.ps1", "ResultContract.ps1", "CheckinContract.generated.ps1"]
      .map(name => fs.copyFile(path.join(root, "scripts", name), path.join(scriptsDirectory, name))),
    fs.writeFile(path.join(sourceDirectory, "manual-target-presence.mjs"),
      "console.log(JSON.stringify(process.argv[2] === '--inspect' ? { counts: [1], reason: 'ready' } : { prepared: true }));\n", "utf8"),
  ]);
}

function resolveAccount(accounts, accountKey) {
  const command = [
    "$ErrorActionPreference = 'Stop'",
    `. ${quotePowerShell(helperPath)}`,
    `$accounts = ${quotePowerShell(JSON.stringify(accounts))} | ConvertFrom-Json`,
    `$resolved = Resolve-AgentRouterAccountConfig -Accounts @($accounts) -AccountKey ${quotePowerShell(accountKey)}`,
    "Write-Output ([string]$resolved.marker)",
  ].join("\r\n");
  return spawnSync(powershellExecutable, [
    "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass",
    "-EncodedCommand", Buffer.from(command, "utf16le").toString("base64"),
  ], { cwd: root, encoding: "utf8" });
}

test("Agent Router login helper accepts accountKey-only configuration and normalized origin", () => {
  const result = resolveAccount([{
    origin: "https://agentrouter.org/",
    accountKey: "GitHub Primary",
    marker: "account-key",
  }], "github-primary");

  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout.trim(), "account-key");
});

test("Agent Router login helper preserves legacy accountId normalization", () => {
  const result = resolveAccount([{
    origin: "https://agentrouter.org",
    accountId: "Linux.DO",
    marker: "legacy-id",
  }], "linux-do");

  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout.trim(), "legacy-id");
});

test("Agent Router login helper rejects duplicate normalized keys", () => {
  const result = resolveAccount([
    { origin: "https://agentrouter.org", accountKey: "Linux.DO", marker: "first" },
    { origin: "https://agentrouter.org/", accountId: "linux-do", marker: "second" },
  ], "linux-do");

  assert.notEqual(result.status, 0);
  assert.equal(result.stdout.trim(), "");
});

test("Agent Router login helper rejects account URLs that are not canonical origins", () => {
  const result = resolveAccount([{
    origin: "https://agentrouter.org/private?account=github",
    accountKey: "github",
    marker: "must-not-match",
  }], "github");

  assert.notEqual(result.status, 0);
  assert.equal(result.stdout.trim(), "");
});

test("Agent Router manual login scripts track, verify, close, and resume one account", async () => {
  const fs = await import("node:fs/promises");
  const [open, close, complete, runner, index] = await Promise.all([
    fs.readFile(openPath, "utf8"),
    fs.readFile(closePath, "utf8"),
    fs.readFile(completePath, "utf8"),
    fs.readFile(runnerPath, "utf8"),
    fs.readFile(indexPath, "utf8"),
  ]);
  assert.match(open, /agentrouter-manual-state\.json/);
  assert.match(open, /processStartedAt/);
  assert.match(open, /launchMarker/);
  assert.match(open, /--checkin-launch=/);
  assert.match(open, /Wait-CheckinVisibleBrowserWindow/);
  assert.match(open, /did not expose one stable visible window/);
  assert.doesNotMatch(open, /about:blank/i);
  assert.match(open, /trackedState/);
  assert.match(open, /trackedProcesses/);
  assert.match(open, /transient marker/);
  assert.match(close, /processStartedAt/);
  assert.match(close, /Get-CheckinManualSessionBrowserProcesses/);
  assert.match(close, /rebound/);
  assert.match(close, /CloseMainWindow/);
  assert.match(close, /potentially reused PID/);
  assert.match(open, /\[switch\]\$ProviderOnly/);
  assert.match(open, /\[switch\]\$AgentRouterOnly/);
  assert.match(open, /ProviderOnly and AgentRouterOnly cannot be used together/);
  assert.match(open, /LinuxDO recovery is two-stage/);
  assert.match(open, /stage = if \(\$ProviderOnly\) \{ 'provider' \} else \{ 'agentrouter' \}/);
  assert.match(close, /agentrouter-linuxdo-provider-state\.json/);
  assert.match(complete, /Run-Checkin\.ps1/);
  assert.match(complete, /-ReauthAccountKey/);
  assert.match(complete, /-PostOAuthVerify/);
  assert.match(complete, /-Attempts 1/);
  assert.match(complete, /state\.stage/);
  assert.match(runner, /-not \$ReauthAccountKey/);
  assert.match(runner, /Test-ReauthAccountAuthoritativelyComplete/);
  assert.match(runner, /if \(-not \$ReauthAccountKey[\s\S]*?Test-NeedsNativeFallbackRetry/);
  assert.match(index, /!listPreflightTargets && !reauthAccountKey/);
});

test("LinuxDO manual recovery uses explicit provider and Agent Router stages", async () => {
  const fs = await import("node:fs/promises");
  const [open, close, readme, helper] = await Promise.all([
    fs.readFile(openPath, "utf8"),
    fs.readFile(closePath, "utf8"),
    fs.readFile(path.join(root, "docs/operations.md"), "utf8"),
    fs.readFile(helperPath, "utf8"),
  ]);
  assert.match(open, /\$provider -eq 'LinuxDO'/);
  assert.match(helper, /oauth-provider-session\.mjs/);
  assert.match(open, /Invoke-LinuxDoProviderSessionProbe/);
  assert.match(open, /function Get-LinuxDoProviderSessionProbe/);
  assert.match(open, /function Write-LinuxDoProviderProbeLog/);
  assert.match(open, /function Write-LinuxDoProviderStage/);
  assert.match(open, /\$existingProviderProbe\.Status -eq 'valid'/);
  assert.match(open, /no visible provider page was opened/);
  assert.match(open, /provider session is indeterminate/);
  assert.match(open, /\$providerSessionProbe\.Status -ne 'valid'/);
  assert.match(open, /\$ProviderOnly/);
  assert.match(open, /\$AgentRouterOnly/);
  assert.match(open, /\$OpenProviderWhenIndeterminate/);
  assert.match(open, /https:\/\/linux\.do\/login/);
  assert.match(open, /\$loginUrls/);
  assert.match(open, /https:\/\/agentrouter\.org\/login/);
  assert.match(open, /\$arguments \+= \$loginUrls/);
  assert.doesNotMatch(open, /\$loginUrls = @\('https:\/\/linux\.do\/login',\s*'https:\/\/agentrouter\.org\/login'\)/);
  assert.match(open, /oauth-login\.mjs/);
  assert.match(open, /'--agent-router-only'/);
  assert.match(open, /'--provider-session-confirmed'/);
  assert.doesNotMatch(open, /'--interactive-attention'/);
  assert.match(open, /Continuing once in one native Edge window before manual takeover/);
  assert.match(open, /\[string\]\$automaticResult\.status -eq 'logged_in'/);
  assert.match(open, /authorizationOutcome/);
  assert.match(open, /authorization_click_failed/);
  assert.match(open, /provider_challenge_not_clickable/);
  assert.match(open, /provider_challenge_unresolved/);
  assert.match(open, /'linuxdo_login_challenge'/);
  assert.match(open, /stage=\$failedStage, authorization=\$failedAuthorization/);
  assert.match(open, /'-ReauthAccountKey', \$requestedAccountKey/);
  assert.match(open, /-PostOAuthVerify/);
  assert.match(open, /'-Attempts', '1'/);
  assert.match(open, /same dedicated window is waiting at stage/);
  assert.match(open, /refusing to open a second window/);
  assert.match(close, /agentrouter-linuxdo-provider-state\.json/);
  assert.match(readme, /带临时本机调试端口的原生 Edge 专用窗口/);
  assert.match(readme, /必须严格分两阶段/);
  assert.match(readme, /三次通过浏览器请求探测/);
  assert.match(readme, /后台页面访问 LinuxDO 首页，再由页面内请求读取该固定端点/);
  assert.match(readme, /不会直接导航到 JSON\/404 页面/);
  assert.match(readme, /只有两种探针都明确无效才打开登录页/);
  assert.match(readme, /同一个 OAuth 页面内最多三次重进 Agent Router/);
  assert.match(readme, /登录提交后只等待当前页面/);
  assert.match(readme, /定向权威复核，不发起第二次 OAuth/);
  assert.match(readme, /最终账号结果必须为 `signed` 或 `already_signed`/);
  assert.match(readme, /-ProviderOnly/);
  assert.match(readme, /-AgentRouterOnly/);
  assert.match(readme, /Test-AgentRouterLinuxDoTurnstile\.ps1/);
});

test("provider handoff distinguishes CF verification, rate limits, and confirmed login expiry", async () => {
  for (const [probe, opensWindow, purpose] of [
    [{ status: "unknown", attempts: 2, challengeObserved: true, rateLimited: true }, true, "verification"],
    [{ status: "unknown", attempts: 2, rateLimited: true }, false, null],
    [{ status: "unknown", attempts: 2 }, false, null],
    [{ status: "invalid", attempts: 2 }, true, "login"],
    [{ status: "valid", attempts: 1 }, false, null],
  ]) {
    const fixtureRoot = await fs.mkdtemp(path.join(os.tmpdir(), "provider-handoff-"));
    const scriptsDirectory = path.join(fixtureRoot, "scripts");
    const sourceDirectory = path.join(fixtureRoot, "src");
    const configDirectory = path.join(fixtureRoot, "config");
    try {
      for (const directory of [scriptsDirectory, sourceDirectory, configDirectory]) {
        await fs.mkdir(directory, { recursive: true });
      }
      await Promise.all([
        fs.copyFile(openPath, path.join(scriptsDirectory, "Open-AgentRouterLogin.ps1")),
        fs.copyFile(helperPath, path.join(scriptsDirectory, "AgentRouterAccount.ps1")),
        fs.writeFile(path.join(scriptsDirectory, "Resolve-Runtime.ps1"), [
          `function Resolve-CheckinNode { param($Config) return ${quotePowerShell(process.execPath)} }`,
          "function Resolve-CheckinBrowser { param($Config) return [pscustomobject]@{ Executable = 'unused.exe'; ProcessName = 'fixture-never.exe' } }",
          "function Get-CimInstance { param($ClassName) return @() }; function Get-CheckinProfileBrowserProcesses { param($Config,$ProfilePath) return @() }",
          "function Start-Process { param($FilePath, $ArgumentList, [switch]$PassThru) return [pscustomobject]@{ Id = 123 } }",
          "function Wait-CheckinVisibleBrowserWindow { param($Config, $ProfilePath, $LaunchMarker) return [pscustomobject]@{ ProcessId = 123; ProcessStartedAt = (Get-Date).ToUniversalTime().ToString('o') } }",
        ].join("\r\n"), "utf8"),
        fs.writeFile(path.join(sourceDirectory, "prepare-native-browser-profile.mjs"), "process.exitCode = 0;\n", "utf8"),
        preparePresenceFixture(scriptsDirectory, sourceDirectory),
        fs.writeFile(path.join(sourceDirectory, "oauth-provider-session.mjs"),
          `console.log(${JSON.stringify(JSON.stringify(probe))}); process.exitCode = ${probe.status === "unknown" ? 2 : 0};\n`, "utf8"),
        fs.writeFile(path.join(configDirectory, "config.json"), JSON.stringify({ agentrouterAccounts: [{
          origin: "https://agentrouter.org", accountKey: "linuxdo", provider: "LinuxDO",
          automationUserDataDir: "data/fixture-provider",
        }] }), "utf8"),
      ]);
      const result = spawnSync(powershellExecutable, ["-NoProfile", "-NonInteractive", "-File",
        path.join(scriptsDirectory, "Open-AgentRouterLogin.ps1"), "-AccountKey", "linuxdo", "-ProviderOnly"],
      { cwd: fixtureRoot, encoding: "utf8", timeout: 30_000 });
      const statePath = path.join(fixtureRoot, "tmp", "agentrouter-manual-state.json");
      assert.equal(await fs.access(statePath).then(() => true).catch(() => false), opensWindow);
      if (opensWindow) {
        assert.equal(result.status, 0, result.stderr);
        assert.match(result.stdout, new RegExp(`provider ${purpose}`));
        const state = JSON.parse(await fs.readFile(statePath, "utf8"));
        assert.equal(state.stage, "provider");
        assert.match(result.stdout, /then run with -AgentRouterOnly/);
      } else if (probe.status === "valid") {
        assert.equal(result.status, 0, result.stderr);
        assert.match(result.stdout, /no visible provider page was opened/);
      } else {
        assert.notEqual(result.status, 0);
        assert.match(`${result.stdout}\n${result.stderr}`, /indeterminate/);
      }
      const providerStatePath = path.join(fixtureRoot, "tmp", "agentrouter-linuxdo-provider-state.json");
      if (probe.status === "valid") {
        const providerState = JSON.parse(await fs.readFile(providerStatePath, "utf8"));
        assert.equal(providerState.probeStatus, "valid");
      } else {
        await assert.rejects(fs.access(providerStatePath), { code: "ENOENT" });
      }
    } finally {
      await fs.rm(fixtureRoot, { recursive: true, force: true });
    }
  }
});

test("LinuxDO Turnstile coordinate fallback is isolated behind an explicit experiment", async () => {
  const [open, experiment, oauth, readme, runner, index, reauth] = await Promise.all([
    fs.readFile(openPath, "utf8"),
    fs.readFile(turnstileExperimentPath, "utf8"),
    fs.readFile(path.join(root, "src", "oauth-login.mjs"), "utf8"),
    fs.readFile(path.join(root, "docs/operations.md"), "utf8"),
    fs.readFile(runnerPath, "utf8"),
    fs.readFile(indexPath, "utf8"),
    fs.readFile(path.join(root, "src", "reauth-checkin.mjs"), "utf8"),
  ]);
  assert.match(open, /\[switch\]\$ExperimentalTurnstileFrameClick/);
  assert.match(open, /--experimental-sso-frame-click/);
  assert.match(open, /Experimental LinuxDO SSO Turnstile outcome/);
  assert.match(experiment, /-ProviderOnly/);
  assert.match(experiment, /-AgentRouterOnly/);
  assert.match(experiment, /-ExperimentalTurnstileFrameClick/);
  assert.match(experiment, /agentrouter-manual-state\.json/);
  assert.match(oauth, /experimentalSsoFrameClick/);
  assert.match(readme, /iframe 坐标回退默认关闭/);
  assert.doesNotMatch(experiment, /password|cookie|token|username|email/i);
  assert.doesNotMatch(`${runner}\n${index}\n${reauth}`, /--experimental-sso-frame-click/);
});

test("LinuxDO Agent Router stage tolerates private OAuth progress on stderr", async () => {
  const fixtureRoot = await fs.mkdtemp(path.join(os.tmpdir(), "agentrouter-stderr-progress-"));
  const scriptsDirectory = path.join(fixtureRoot, "scripts");
  const sourceDirectory = path.join(fixtureRoot, "src");
  const configDirectory = path.join(fixtureRoot, "config");
  const tmpDirectory = path.join(fixtureRoot, "tmp");
  const profile = path.join(fixtureRoot, "data", "edge-agentrouter-linuxdo");
  try {
    await Promise.all([
      fs.mkdir(scriptsDirectory, { recursive: true }),
      fs.mkdir(sourceDirectory, { recursive: true }),
      fs.mkdir(configDirectory, { recursive: true }),
      fs.mkdir(tmpDirectory, { recursive: true }),
      fs.mkdir(profile, { recursive: true }),
    ]);
    await Promise.all([
      fs.copyFile(openPath, path.join(scriptsDirectory, "Open-AgentRouterLogin.ps1")),
      fs.copyFile(helperPath, path.join(scriptsDirectory, "AgentRouterAccount.ps1")),
      fs.writeFile(path.join(scriptsDirectory, "Resolve-Runtime.ps1"), [
        "function Resolve-CheckinNode { param($Config) return " + quotePowerShell(process.execPath) + " }",
        "function Resolve-CheckinBrowser { param($Config) return [pscustomobject]@{ Executable = 'unused.exe'; ProcessName = 'codex-agentrouter-test-never.exe'; DisplayName = 'Test Edge' } }",
        "function Get-CimInstance { param($ClassName) return @() }; function Get-CheckinProfileBrowserProcesses { param($Config,$ProfilePath) return @() }",
      ].join("\r\n"), "utf8"),
      fs.writeFile(path.join(scriptsDirectory, "Run-Checkin.ps1"), [
        "param([string]$ReauthAccountKey, [switch]$PostOAuthVerify, [int]$Attempts, [switch]$SuppressReport)",
        "if ($ReauthAccountKey -ne 'linuxdo') { exit 9 }",
        "if (-not $PostOAuthVerify -or $Attempts -ne 1) { exit 8 }",
        "exit 0",
      ].join("\r\n"), "utf8"),
      fs.writeFile(path.join(sourceDirectory, "prepare-native-browser-profile.mjs"), "process.exitCode = 0;\n", "utf8"),
      preparePresenceFixture(scriptsDirectory, sourceDirectory),
      fs.writeFile(path.join(sourceDirectory, "probe-agentrouter-session.mjs"), "console.log(JSON.stringify({ action: 'resume' }));\n", "utf8"),
      fs.writeFile(path.join(sourceDirectory, "oauth-provider-session.mjs"), [
        "process.stdout.write(JSON.stringify({ status: 'unknown', attempts: 6 }) + '\\n');",
        "process.exitCode = 2;",
      ].join("\n"), "utf8"),
      fs.writeFile(path.join(sourceDirectory, "oauth-login.mjs"), [
        "process.stderr.write(JSON.stringify({ oauthStage: 'target_login' }) + '\\n');",
        "process.stdout.write(JSON.stringify({ status: 'logged_in', oauthStage: 'completed' }) + '\\n');",
      ].join("\n"), "utf8"),
      fs.writeFile(path.join(configDirectory, "config.json"), JSON.stringify({
        agentrouterAccounts: [{
          origin: "https://agentrouter.org",
          accountKey: "linuxdo",
          provider: "LinuxDO",
          automationUserDataDir: "data/edge-agentrouter-linuxdo",
        }],
      }), "utf8"),
      fs.writeFile(path.join(tmpDirectory, "agentrouter-linuxdo-provider-state.json"), JSON.stringify({
        schemaVersion: 2,
        accountKey: "linuxdo",
        profile,
        probeStatus: "valid",
        closedAt: new Date().toISOString(),
      }), "utf8"),
    ]);

    const result = spawnSync(powershellExecutable, [
      "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass",
      "-File", path.join(scriptsDirectory, "Open-AgentRouterLogin.ps1"),
      "-AccountKey", "linuxdo", "-AgentRouterOnly",
    ], { cwd: fixtureRoot, encoding: "utf8", timeout: 30_000 });

    assert.equal(result.status, 0, result.stderr);
    assert.match(`${result.stdout}\n${result.stderr}`, /continuing from the fresh explicit valid provider stage/);
    assert.match(result.stdout, /Executed one Agent Router OAuth for accountKey 'linuxdo'/);
    await assert.rejects(
      fs.access(path.join(tmpDirectory, "agentrouter-linuxdo-provider-state.json")),
      { code: "ENOENT" },
    );
    await assert.rejects(
      fs.access(path.join(tmpDirectory, "agentrouter-manual-state.json")),
      { code: "ENOENT" },
    );
  } finally {
    await fs.rm(fixtureRoot, { recursive: true, force: true });
  }
});

test("LinuxDO restart recovery continues into OAuth after the logout boundary is established", async () => {
  const source = await fs.readFile(openPath, "utf8");
  const restartBlock = source.match(/if \(\$recoveryAction -in @\('restart', 'verify_logout'\)\) \{[\s\S]*?\n    \}/)?.[0] ?? "";
  const oauthIndex = source.indexOf("$oauthArguments = @(");
  const restartIndex = source.indexOf("if ($recoveryAction -in @('restart', 'verify_logout'))");

  assert.ok(restartIndex >= 0);
  assert.ok(oauthIndex > restartIndex);
  assert.match(restartBlock, /\$recoveryAction = Get-AgentRouterRecoveryAction/);
  assert.match(restartBlock, /\$recoveryAction -ne 'resume'/);
  assert.doesNotMatch(source, /\$ranFullCheckin/);
  assert.doesNotMatch(source, /if \(-not \$ranFullCheckin\)/);
});

test("LinuxDO helper reports SSO and authorization Turnstile outcomes separately", async () => {
  const source = await fs.readFile(openPath, "utf8");
  assert.match(source, /Experimental LinuxDO SSO Turnstile outcome/);
  assert.match(source, /LinuxDO authorization Turnstile outcome/);
  assert.match(source, /providerAuthorizationChallengeOutcome/);
  assert.match(source, /providerAuthorizationChallengeClicks/);
});

test("Agent Router OAuth failure rechecks the isolated target before opening a manual window", async () => {
  const fixtureRoot = await fs.mkdtemp(path.join(os.tmpdir(), "agentrouter-target-recheck-"));
  const scriptsDirectory = path.join(fixtureRoot, "scripts");
  const sourceDirectory = path.join(fixtureRoot, "src");
  const configDirectory = path.join(fixtureRoot, "config");
  const tmpDirectory = path.join(fixtureRoot, "tmp");
  const profile = path.join(fixtureRoot, "data", "edge-agentrouter-linuxdo");
  try {
    await Promise.all([
      fs.mkdir(scriptsDirectory, { recursive: true }),
      fs.mkdir(sourceDirectory, { recursive: true }),
      fs.mkdir(configDirectory, { recursive: true }),
      fs.mkdir(tmpDirectory, { recursive: true }),
      fs.mkdir(profile, { recursive: true }),
    ]);
    await Promise.all([
      fs.copyFile(openPath, path.join(scriptsDirectory, "Open-AgentRouterLogin.ps1")),
      fs.copyFile(helperPath, path.join(scriptsDirectory, "AgentRouterAccount.ps1")),
      fs.writeFile(path.join(scriptsDirectory, "Resolve-Runtime.ps1"), [
        "function Resolve-CheckinNode { param($Config) return " + quotePowerShell(process.execPath) + " }",
        "function Resolve-CheckinBrowser { param($Config) return [pscustomobject]@{ Executable = 'must-not-start.exe'; ProcessName = 'codex-agentrouter-test-never.exe'; DisplayName = 'Test Edge' } }",
        "function Get-CimInstance { param($ClassName) return @() }; function Get-CheckinProfileBrowserProcesses { param($Config,$ProfilePath) return @() }",
      ].join("\r\n"), "utf8"),
      fs.writeFile(path.join(sourceDirectory, "prepare-native-browser-profile.mjs"), "process.exitCode = 0;\n", "utf8"),
      preparePresenceFixture(scriptsDirectory, sourceDirectory),
      fs.writeFile(path.join(sourceDirectory, "oauth-provider-session.mjs"), "process.stdout.write(JSON.stringify({ status: 'valid' }) + '\\n');\n", "utf8"),
      fs.writeFile(path.join(sourceDirectory, "oauth-login.mjs"), [
        "process.stdout.write(JSON.stringify({ status: 'needs_attention', oauthStage: 'target_callback' }) + '\\n');",
        "process.exitCode = 2;",
      ].join("\n"), "utf8"),
      fs.writeFile(path.join(sourceDirectory, "probe-agentrouter-session.mjs"), [
        "console.log(JSON.stringify(process.argv.includes('--recovery-state') ? { action: 'resume' } : { status: 'already_signed' }));",
      ].join("\n"), "utf8"),
      fs.writeFile(path.join(scriptsDirectory, "Run-Checkin.ps1"), [
        "param([string]$ReauthAccountKey, [switch]$PostOAuthVerify, [int]$Attempts, [switch]$SuppressReport)",
        "if ($ReauthAccountKey -ne 'linuxdo' -or -not $PostOAuthVerify -or -not $SuppressReport) { exit 9 }",
        "[System.IO.File]::WriteAllText(" + quotePowerShell(path.join(tmpDirectory, "verified.txt")) + ", 'reconciled')",
        "exit 0",
      ].join("\r\n"), "utf8"),
      fs.writeFile(path.join(configDirectory, "config.json"), JSON.stringify({
        agentrouterAccounts: [{
          origin: "https://agentrouter.org",
          accountKey: "linuxdo",
          provider: "LinuxDO",
          automationUserDataDir: "data/edge-agentrouter-linuxdo",
        }],
      }), "utf8"),
      fs.writeFile(path.join(tmpDirectory, "agentrouter-linuxdo-provider-state.json"), JSON.stringify({
        accountKey: "linuxdo",
        profile,
      }), "utf8"),
    ]);

    const result = spawnSync(powershellExecutable, [
      "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass",
      "-File", path.join(scriptsDirectory, "Open-AgentRouterLogin.ps1"),
      "-AccountKey", "linuxdo", "-AgentRouterOnly",
    ], { cwd: fixtureRoot, encoding: "utf8", timeout: 30_000 });

    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /authoritatively confirms today's check-in/);
    assert.equal(await fs.readFile(path.join(tmpDirectory, "verified.txt"), "utf8"), "reconciled");
    await assert.rejects(
      fs.access(path.join(tmpDirectory, "agentrouter-manual-state.json")),
      { code: "ENOENT" },
    );
    await assert.rejects(
      fs.access(path.join(tmpDirectory, "agentrouter-linuxdo-provider-state.json")),
      { code: "ENOENT" },
    );
  } finally {
    await fs.rm(fixtureRoot, { recursive: true, force: true });
  }
});

test("LinuxDO provider helper skips the visible page when the existing session is valid", async () => {
  const fixtureRoot = await fs.mkdtemp(path.join(os.tmpdir(), "agentrouter-provider-reuse-"));
  const scriptsDirectory = path.join(fixtureRoot, "scripts");
  const sourceDirectory = path.join(fixtureRoot, "src");
  const configDirectory = path.join(fixtureRoot, "config");
  const tmpDirectory = path.join(fixtureRoot, "tmp");
  const profile = path.join(fixtureRoot, "data", "edge-agentrouter-linuxdo");
  try {
    await Promise.all([
      fs.mkdir(scriptsDirectory, { recursive: true }),
      fs.mkdir(sourceDirectory, { recursive: true }),
      fs.mkdir(configDirectory, { recursive: true }),
      fs.mkdir(tmpDirectory, { recursive: true }),
      fs.mkdir(profile, { recursive: true }),
    ]);
    await Promise.all([
      fs.copyFile(openPath, path.join(scriptsDirectory, "Open-AgentRouterLogin.ps1")),
      fs.copyFile(helperPath, path.join(scriptsDirectory, "AgentRouterAccount.ps1")),
      fs.writeFile(path.join(scriptsDirectory, "Resolve-Runtime.ps1"), [
        "function Resolve-CheckinNode { param($Config) return " + quotePowerShell(process.execPath) + " }",
        "function Resolve-CheckinBrowser { param($Config) return [pscustomobject]@{ Executable = 'must-not-start.exe'; ProcessName = 'codex-agentrouter-test-never.exe'; DisplayName = 'Test Edge' } }",
        "function Get-CimInstance { param($ClassName) return @() }; function Get-CheckinProfileBrowserProcesses { param($Config,$ProfilePath) return @() }",
      ].join("\r\n"), "utf8"),
      fs.writeFile(path.join(sourceDirectory, "prepare-native-browser-profile.mjs"), "process.exitCode = 0;\n", "utf8"),
      preparePresenceFixture(scriptsDirectory, sourceDirectory),
      fs.writeFile(path.join(sourceDirectory, "oauth-provider-session.mjs"), "process.stdout.write(JSON.stringify({ status: 'valid' }) + '\\n');\n", "utf8"),
      fs.writeFile(path.join(configDirectory, "config.json"), JSON.stringify({
        agentrouterAccounts: [{
          origin: "https://agentrouter.org",
          accountKey: "linuxdo",
          provider: "LinuxDO",
          automationUserDataDir: "data/edge-agentrouter-linuxdo",
        }],
      }), "utf8"),
    ]);

    const result = spawnSync(powershellExecutable, [
      "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass",
      "-File", path.join(scriptsDirectory, "Open-AgentRouterLogin.ps1"),
      "-AccountKey", "linuxdo", "-ProviderOnly",
    ], { cwd: fixtureRoot, encoding: "utf8", timeout: 30_000 });

    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /no visible provider page was opened/);
    const providerStage = JSON.parse(await fs.readFile(
      path.join(tmpDirectory, "agentrouter-linuxdo-provider-state.json"),
      "utf8",
    ));
    assert.equal(providerStage.accountKey, "linuxdo");
    await assert.rejects(
      fs.access(path.join(tmpDirectory, "agentrouter-manual-state.json")),
      { code: "ENOENT" },
    );
  } finally {
    await fs.rm(fixtureRoot, { recursive: true, force: true });
  }
});

test("LinuxDO one-shot handoff continues automatically after a valid probe or native window closure", async () => {
  for (const nativeHandoff of [false, true]) {
    const fixtureRoot = await fs.mkdtemp(path.join(os.tmpdir(), "linuxdo-continuation-"));
    const scriptsDirectory = path.join(fixtureRoot, "scripts");
    const sourceDirectory = path.join(fixtureRoot, "src");
    const tmpDirectory = path.join(fixtureRoot, "tmp");
    const configDirectory = path.join(fixtureRoot, "config");
    const verifiedPath = path.join(tmpDirectory, "verified.txt");
    const launchesPath = path.join(tmpDirectory, "launches.json");
    try {
      for (const directory of [scriptsDirectory, sourceDirectory, tmpDirectory, configDirectory]) {
        await fs.mkdir(directory, { recursive: true });
      }
      await Promise.all([
        fs.copyFile(openPath, path.join(scriptsDirectory, "Open-AgentRouterLogin.ps1")),
        fs.copyFile(closePath, path.join(scriptsDirectory, "Close-AgentRouterLogin.ps1")),
        fs.copyFile(helperPath, path.join(scriptsDirectory, "AgentRouterAccount.ps1")),
        fs.writeFile(path.join(scriptsDirectory, "Resolve-Runtime.ps1"), [
          `function Resolve-CheckinNode { param($Config) return ${quotePowerShell(process.execPath)} }`,
          "function Resolve-CheckinBrowser { param($Config) return [pscustomobject]@{ Executable = 'fixture-never.exe'; ProcessName = 'fixture-never.exe' } }",
          "function Get-CimInstance { param($ClassName) return @() }",
          "function Get-CheckinManualSessionBrowserProcesses { param($Config, $ProfilePath, $State) return @() }",
          "function Get-CheckinProfileBrowserProcesses { param($Config, $ProfilePath) return @() }",
          "function Start-Process { param($FilePath, $ArgumentList, [switch]$PassThru) [System.IO.File]::WriteAllText(" + quotePowerShell(launchesPath) + ", ($ArgumentList | ConvertTo-Json)); return [pscustomobject]@{ Id = 123 } }",
          "function Wait-CheckinVisibleBrowserWindow { param($Config, $ProfilePath, $LaunchMarker) return [pscustomobject]@{ ProcessId = 123; ProcessStartedAt = [datetime]::UtcNow.ToString('o') } }",
        ].join("\r\n"), "utf8"),
        fs.writeFile(path.join(sourceDirectory, "prepare-native-browser-profile.mjs"), "process.exitCode = 0;\n", "utf8"),
        preparePresenceFixture(scriptsDirectory, sourceDirectory),
        fs.writeFile(path.join(sourceDirectory, "oauth-provider-session.mjs"), [
          "import fs from 'node:fs';",
          `const file = ${JSON.stringify(path.join(tmpDirectory, "probe-count.txt"))};`,
          "const count = Number(fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : 0) + 1; fs.writeFileSync(file, String(count));",
          `const blocked = ${nativeHandoff} && count === 1;`,
          "console.log(JSON.stringify({ status: blocked ? 'unknown' : 'valid', attempts: 1, challengeObserved: blocked })); process.exitCode = blocked ? 2 : 0;",
        ].join("\n"), "utf8"),
        fs.writeFile(path.join(sourceDirectory, "probe-agentrouter-session.mjs"), "console.log(JSON.stringify({ action: 'resume' }));\n", "utf8"),
        fs.writeFile(path.join(sourceDirectory, "oauth-login.mjs"), "console.log(JSON.stringify({ status: 'logged_in', oauthStage: 'completed' }));\n", "utf8"),
        fs.writeFile(path.join(scriptsDirectory, "Run-Checkin.ps1"), [
          "param([string]$ReauthAccountKey, [switch]$PostOAuthVerify, [int]$Attempts, [switch]$SuppressReport)",
          "if ($ReauthAccountKey -ne 'linuxdo' -or -not $PostOAuthVerify -or $Attempts -ne 1) { exit 9 }",
          "[System.IO.File]::WriteAllText(" + quotePowerShell(verifiedPath) + ", 'verified')",
          "exit 0",
        ].join("\r\n"), "utf8"),
        fs.writeFile(path.join(configDirectory, "config.json"), JSON.stringify({ agentrouterAccounts: [{
          origin: "https://agentrouter.org", accountKey: "linuxdo", provider: "LinuxDO",
          automationUserDataDir: "data/fixture-provider",
        }] }), "utf8"),
      ]);
      const result = spawnSync(powershellExecutable, ["-NoProfile", "-NonInteractive", "-File",
        path.join(scriptsDirectory, "Open-AgentRouterLogin.ps1"), "-AccountKey", "linuxdo", "-ProviderOnly",
        "-ContinueToAgentRouter"], { cwd: fixtureRoot, encoding: "utf8", timeout: 30_000 });
      assert.equal(result.status, 0, result.stderr);
      assert.equal(await fs.readFile(verifiedPath, "utf8"), "verified");
      assert.match(result.stdout, /Executed one Agent Router OAuth/);
      for (const file of ["agentrouter-manual-state.json", "agentrouter-linuxdo-provider-state.json"]) {
        await assert.rejects(fs.access(path.join(tmpDirectory, file)), { code: "ENOENT" });
      }
      if (nativeHandoff) {
        assert.match(result.stdout, /recorded its verified session/);
        const argumentsUsed = JSON.parse(await fs.readFile(launchesPath, "utf8"));
        assert.ok(argumentsUsed.includes("https://linux.do/"));
        assert.ok(!argumentsUsed.includes("https://agentrouter.org/login"));
      } else {
        await assert.rejects(fs.access(launchesPath), { code: "ENOENT" });
      }
    } finally {
      await fs.rm(fixtureRoot, { recursive: true, force: true });
    }
  }
});

test("closing LinuxDO requires valid evidence and retains indeterminate stages with backoff", async () => {
  for (const status of ["valid", "unknown", "invalid", "not_supported"]) {
    const fixtureRoot = await fs.mkdtemp(path.join(os.tmpdir(), "linuxdo-close-proof-"));
    const scriptsDirectory = path.join(fixtureRoot, "scripts");
    const sourceDirectory = path.join(fixtureRoot, "src");
    const tmpDirectory = path.join(fixtureRoot, "tmp");
    const configDirectory = path.join(fixtureRoot, "config");
    const profile = path.join(fixtureRoot, "data", "fixture-provider");
    const continuedPath = path.join(tmpDirectory, "continued.txt");
    try {
      for (const directory of [scriptsDirectory, sourceDirectory, tmpDirectory, configDirectory]) {
        await fs.mkdir(directory, { recursive: true });
      }
      await Promise.all([
        fs.copyFile(closePath, path.join(scriptsDirectory, "Close-AgentRouterLogin.ps1")),
        fs.copyFile(helperPath, path.join(scriptsDirectory, "AgentRouterAccount.ps1")),
        fs.writeFile(path.join(scriptsDirectory, "Resolve-Runtime.ps1"), [
          `function Resolve-CheckinNode { param($Config) return ${quotePowerShell(process.execPath)} }`,
          "function Get-CheckinManualSessionBrowserProcesses { param($Config, $ProfilePath, $State) return @() }",
          "function Get-CheckinProfileBrowserProcesses { param($Config, $ProfilePath) return @() }",
        ].join("\r\n"), "utf8"),
        fs.writeFile(path.join(scriptsDirectory, "Open-AgentRouterLogin.ps1"), [
          "param([string]$AccountKey, [switch]$AgentRouterOnly)",
          "if ($AccountKey -ne 'linuxdo' -or -not $AgentRouterOnly) { exit 9 }",
          "[System.IO.File]::WriteAllText(" + quotePowerShell(continuedPath) + ", 'continued')",
        ].join("\r\n"), "utf8"),
        fs.writeFile(path.join(sourceDirectory, "oauth-provider-session.mjs"),
          `console.log(JSON.stringify({ status: '${status}', attempts: 2 })); process.exitCode = ${status === "unknown" ? 2 : 0};\n`, "utf8"),
        fs.writeFile(path.join(configDirectory, "config.json"), JSON.stringify({ agentrouterAccounts: [{
          origin: "https://agentrouter.org", accountKey: "linuxdo", provider: "LinuxDO",
          automationUserDataDir: "data/fixture-provider",
        }] }), "utf8"),
        fs.writeFile(path.join(tmpDirectory, "agentrouter-manual-state.json"), JSON.stringify({
          accountKey: "linuxdo", profile, pid: 123, stage: "provider", continueToAgentRouter: true,
        }), "utf8"),
        fs.writeFile(path.join(tmpDirectory, "agentrouter-linuxdo-provider-state.json"), JSON.stringify({
          accountKey: "linuxdo", profile, probeStatus: "valid", closedAt: new Date().toISOString(),
        }), "utf8"),
      ]);
      const result = spawnSync(powershellExecutable, ["-NoProfile", "-NonInteractive", "-File",
        path.join(scriptsDirectory, "Close-AgentRouterLogin.ps1"), "-AccountKey", "linuxdo"],
      { cwd: fixtureRoot, encoding: "utf8", timeout: 30_000 });
      await assert.rejects(fs.access(path.join(tmpDirectory, "agentrouter-manual-state.json")), { code: "ENOENT" });
      if (status === "valid") {
        assert.equal(result.status, 0, result.stderr);
        assert.equal(await fs.readFile(continuedPath, "utf8"), "continued");
        const stage = JSON.parse(await fs.readFile(path.join(tmpDirectory, "agentrouter-linuxdo-provider-state.json"), "utf8"));
        assert.equal(stage.probeStatus, "valid");
        assert.equal(stage.probeAttempts, 2);
      } else if (status === "invalid") {
        assert.notEqual(result.status, 0);
        assert.match(result.stderr, /No valid stage or Agent Router login was assumed/);
        await assert.rejects(fs.access(continuedPath), { code: "ENOENT" });
        await assert.rejects(fs.access(path.join(tmpDirectory, "agentrouter-linuxdo-provider-state.json")), { code: "ENOENT" });
      } else {
        assert.notEqual(result.status, 0);
        assert.match(result.stderr, /closed stage is retained/);
        await assert.rejects(fs.access(continuedPath), { code: "ENOENT" });
        const pending = JSON.parse(await fs.readFile(path.join(tmpDirectory, "agentrouter-linuxdo-provider-state.json"), "utf8"));
        assert.equal(pending.stage, "provider_pending");
        assert.equal(pending.probeStatus, status);
        assert.equal(pending.verificationFailures, 1);
        assert.equal(pending.continueToAgentRouter, true);
        assert.ok(Date.parse(pending.nextProbeAt) >= Date.parse(pending.checkedAt) + 120_000);
      }
    } finally {
      await fs.rm(fixtureRoot, { recursive: true, force: true });
    }
  }
});

test("scheduler resumes closed dedicated stages but leaves active or unverifiable windows alone", async () => {
  const fixtureRoot = await fs.mkdtemp(path.join(os.tmpdir(), "linuxdo-closed-stage-"));
  try {
    const command = [
      "$ErrorActionPreference = 'Stop'",
      `. ${quotePowerShell(helperPath)}`,
      `$agentRouterManualStatePath = ${quotePowerShell(path.join(fixtureRoot, "manual.json"))}`,
      `$agentRouterProviderStagePath = ${quotePowerShell(path.join(fixtureRoot, "provider.json"))}`,
      `$ast = [System.Management.Automation.Language.Parser]::ParseFile(${quotePowerShell(schedulerPath)}, [ref]$null, [ref]$null)`,
      "foreach ($name in @('Get-AgentRouterOrigins', 'Get-AgentRouterManualAction')) {",
      "    $definition = $ast.Find({ param($entry) $entry -is [System.Management.Automation.Language.FunctionDefinitionAst] -and $entry.Name -eq $name }, $false)",
      "    Invoke-Expression $definition.Extent.Text",
      "}",
      "function ConvertTo-ManualAbandonmentOrigin($Value) { return [string]$Value }",
      "function Get-CheckinProfileBrowserProcesses { param($Config, $ProfilePath) if ($script:fixtureQueryFails) { throw 'query failed' }; if ($script:fixtureRunning) { return [pscustomobject]@{ ProcessId = 123 } }; return @() }",
      "$handoff = [pscustomobject]@{ Mode = 'awaiting_manual_handoff'; Targets = @([pscustomobject]@{ origin = 'https://agentrouter.org'; accountKeys = @('linuxdo') }) }",
      "$config = [pscustomobject]@{ agentrouterAccounts = @([pscustomobject]@{ origin = 'https://agentrouter.org' }) }",
      "$actions = @()",
      "foreach ($scenario in @('provider', 'agentrouter', 'running', 'unverifiable')) {",
      "    $stage = if ($scenario -eq 'agentrouter') { 'agentrouter' } else { 'provider' }",
      "    [System.IO.File]::WriteAllText($agentRouterManualStatePath, ([ordered]@{ accountKey = 'linuxdo'; profile = 'fixture'; stage = $stage } | ConvertTo-Json))",
      "    $script:fixtureRunning = $scenario -eq 'running'",
      "    $script:fixtureQueryFails = $scenario -eq 'unverifiable'",
      "    $actions += [string](Get-AgentRouterManualAction $handoff $config).Action",
      "}",
      "ConvertTo-Json -InputObject $actions -Compress",
    ].join("\r\n");
    const result = spawnSync(powershellExecutable, ["-NoProfile", "-NonInteractive", "-EncodedCommand",
      Buffer.from(command, "utf16le").toString("base64")], { cwd: root, encoding: "utf8", timeout: 30_000 });
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(JSON.parse(result.stdout.trim()), ["provider_closed", "complete", "active", "active"]);
  } finally {
    await fs.rm(fixtureRoot, { recursive: true, force: true });
  }
});

test("LinuxDO provider helper does not open a visible page for an indeterminate session", async () => {
  const fixtureRoot = await fs.mkdtemp(path.join(os.tmpdir(), "agentrouter-provider-unknown-"));
  const scriptsDirectory = path.join(fixtureRoot, "scripts");
  const sourceDirectory = path.join(fixtureRoot, "src");
  const configDirectory = path.join(fixtureRoot, "config");
  const tmpDirectory = path.join(fixtureRoot, "tmp");
  const profile = path.join(fixtureRoot, "data", "edge-agentrouter-linuxdo");
  const launchRecordPath = path.join(tmpDirectory, "launch.json");
  try {
    await Promise.all([
      fs.mkdir(scriptsDirectory, { recursive: true }),
      fs.mkdir(sourceDirectory, { recursive: true }),
      fs.mkdir(configDirectory, { recursive: true }),
      fs.mkdir(tmpDirectory, { recursive: true }),
      fs.mkdir(profile, { recursive: true }),
    ]);
    await Promise.all([
      fs.copyFile(openPath, path.join(scriptsDirectory, "Open-AgentRouterLogin.ps1")),
      fs.copyFile(helperPath, path.join(scriptsDirectory, "AgentRouterAccount.ps1")),
      fs.writeFile(path.join(scriptsDirectory, "Resolve-Runtime.ps1"), [
        "function Resolve-CheckinNode { param($Config) return " + quotePowerShell(process.execPath) + " }",
        "function Resolve-CheckinBrowser { param($Config) return [pscustomobject]@{ Executable = 'must-not-start.exe'; ProcessName = 'codex-agentrouter-test-never.exe'; DisplayName = 'Test Edge' } }",
        "function Get-CimInstance { param($ClassName) return @() }; function Get-CheckinProfileBrowserProcesses { param($Config,$ProfilePath) return @() }",
        "function Start-Process { param($FilePath, $ArgumentList, [switch]$PassThru) [System.IO.File]::WriteAllText(" + quotePowerShell(launchRecordPath) + ", ($ArgumentList | ConvertTo-Json), [System.Text.UTF8Encoding]::new($false)); return [pscustomobject]@{ Id = 4242; StartTime = [datetime]::UtcNow } }",
        "function Wait-CheckinVisibleBrowserWindow { return [pscustomobject]@{ ProcessId = 4343; ProcessStartedAt = [datetime]::UtcNow.ToString('o') } }",
      ].join("\r\n"), "utf8"),
      fs.writeFile(path.join(sourceDirectory, "prepare-native-browser-profile.mjs"), "process.exitCode = 0;\n", "utf8"),
      preparePresenceFixture(scriptsDirectory, sourceDirectory),
      fs.writeFile(path.join(sourceDirectory, "oauth-provider-session.mjs"), [
        "process.stdout.write(JSON.stringify({ status: 'unknown', attempts: 3 }) + '\\n');",
        "process.exitCode = 2;",
      ].join("\n"), "utf8"),
      fs.writeFile(path.join(configDirectory, "config.json"), JSON.stringify({
        agentrouterAccounts: [{
          origin: "https://agentrouter.org",
          accountKey: "linuxdo",
          provider: "LinuxDO",
          automationUserDataDir: "data/edge-agentrouter-linuxdo",
        }],
      }), "utf8"),
    ]);

    const result = spawnSync(powershellExecutable, [
      "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass",
      "-File", path.join(scriptsDirectory, "Open-AgentRouterLogin.ps1"),
      "-AccountKey", "linuxdo", "-ProviderOnly",
    ], { cwd: fixtureRoot, encoding: "utf8", timeout: 30_000 });

    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /session is indeterminate after 3 bounded probe attempt/);
    const probeLog = JSON.parse(await fs.readFile(
      path.join(tmpDirectory, "agentrouter-linuxdo-provider-probe.json"),
      "utf8",
    ));
    assert.deepEqual(
      { stage: probeLog.stage, status: probeLog.status, attempts: probeLog.attempts },
      { stage: "provider", status: "unknown", attempts: 3 },
    );
    await assert.rejects(
      fs.access(path.join(tmpDirectory, "agentrouter-manual-state.json")),
      { code: "ENOENT" },
    );
    await assert.rejects(
      fs.access(path.join(tmpDirectory, "agentrouter-linuxdo-provider-state.json")),
      { code: "ENOENT" },
    );

    const explicitResult = spawnSync(powershellExecutable, [
      "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass",
      "-File", path.join(scriptsDirectory, "Open-AgentRouterLogin.ps1"),
      "-AccountKey", "linuxdo", "-ProviderOnly", "-OpenProviderWhenIndeterminate",
    ], { cwd: fixtureRoot, encoding: "utf8", timeout: 30_000 });

    assert.equal(explicitResult.status, 0, explicitResult.stderr);
    assert.match(
      `${explicitResult.stdout}\n${explicitResult.stderr}`,
      /Opening one native no-CDP provider window/,
    );
    assert.match(explicitResult.stdout, /Opened only the LinuxDO provider login/);
    const launchArguments = JSON.parse(await fs.readFile(launchRecordPath, "utf8"));
    assert.ok(launchArguments.includes("https://linux.do/login"));
    const manualState = JSON.parse(await fs.readFile(
      path.join(tmpDirectory, "agentrouter-manual-state.json"),
      "utf8",
    ));
    assert.equal(manualState.stage, "provider");
  } finally {
    await fs.rm(fixtureRoot, { recursive: true, force: true });
  }
});

test("LinuxDO provider helper opens the manual page only after definitive invalid probes", async () => {
  const fixtureRoot = await fs.mkdtemp(path.join(os.tmpdir(), "agentrouter-provider-invalid-"));
  const scriptsDirectory = path.join(fixtureRoot, "scripts");
  const sourceDirectory = path.join(fixtureRoot, "src");
  const configDirectory = path.join(fixtureRoot, "config");
  const tmpDirectory = path.join(fixtureRoot, "tmp");
  const profile = path.join(fixtureRoot, "data", "edge-agentrouter-linuxdo");
  const launchRecordPath = path.join(tmpDirectory, "launch.json");
  try {
    await Promise.all([
      fs.mkdir(scriptsDirectory, { recursive: true }),
      fs.mkdir(sourceDirectory, { recursive: true }),
      fs.mkdir(configDirectory, { recursive: true }),
      fs.mkdir(tmpDirectory, { recursive: true }),
      fs.mkdir(profile, { recursive: true }),
    ]);
    await Promise.all([
      fs.copyFile(openPath, path.join(scriptsDirectory, "Open-AgentRouterLogin.ps1")),
      fs.copyFile(helperPath, path.join(scriptsDirectory, "AgentRouterAccount.ps1")),
      fs.writeFile(path.join(scriptsDirectory, "Resolve-Runtime.ps1"), [
        "function Resolve-CheckinNode { param($Config) return " + quotePowerShell(process.execPath) + " }",
        "function Resolve-CheckinBrowser { param($Config) return [pscustomobject]@{ Executable = 'mock-edge.exe'; ProcessName = 'codex-agentrouter-test-never.exe'; DisplayName = 'Test Edge' } }",
        "function Get-CimInstance { param($ClassName) return @() }; function Get-CheckinProfileBrowserProcesses { param($Config,$ProfilePath) return @() }",
        "function Start-Process { param($FilePath, $ArgumentList, [switch]$PassThru) [System.IO.File]::WriteAllText(" + quotePowerShell(launchRecordPath) + ", ($ArgumentList | ConvertTo-Json), [System.Text.UTF8Encoding]::new($false)); return [pscustomobject]@{ Id = 4242; StartTime = [datetime]::UtcNow } }",
        "function Wait-CheckinVisibleBrowserWindow { return [pscustomobject]@{ ProcessId = 4343; ProcessStartedAt = [datetime]::UtcNow.ToString('o') } }",
      ].join("\r\n"), "utf8"),
      fs.writeFile(path.join(sourceDirectory, "prepare-native-browser-profile.mjs"), "process.exitCode = 0;\n", "utf8"),
      preparePresenceFixture(scriptsDirectory, sourceDirectory),
      fs.writeFile(path.join(sourceDirectory, "oauth-provider-session.mjs"), "process.stdout.write(JSON.stringify({ status: 'invalid', attempts: 3 }) + '\\n');\n", "utf8"),
      fs.writeFile(path.join(configDirectory, "config.json"), JSON.stringify({
        agentrouterAccounts: [{
          origin: "https://agentrouter.org",
          accountKey: "linuxdo",
          provider: "LinuxDO",
          automationUserDataDir: "data/edge-agentrouter-linuxdo",
        }],
      }), "utf8"),
    ]);

    const result = spawnSync(powershellExecutable, [
      "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass",
      "-File", path.join(scriptsDirectory, "Open-AgentRouterLogin.ps1"),
      "-AccountKey", "linuxdo", "-ProviderOnly",
    ], { cwd: fixtureRoot, encoding: "utf8", timeout: 30_000 });

    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /Opened only the LinuxDO provider login/);
    const launchArguments = JSON.parse(await fs.readFile(launchRecordPath, "utf8"));
    assert.ok(launchArguments.includes("https://linux.do/login"));
    assert.ok(!launchArguments.includes("https://agentrouter.org/login"));
    const manualState = JSON.parse(await fs.readFile(
      path.join(tmpDirectory, "agentrouter-manual-state.json"),
      "utf8",
    ));
    assert.equal(manualState.stage, "provider");
  } finally {
    await fs.rm(fixtureRoot, { recursive: true, force: true });
  }
});

test("普通人工入口拒绝 Agent Router，避免误用非账号隔离会话", async () => {
  const fs = await import("node:fs/promises");
  const manual = await fs.readFile(manualPath, "utf8");
  const nativeLauncher = await fs.readFile(nativeLauncherPath, "utf8");
  assert.match(manual, /Agent Router 必须使用专用入口/);
  assert.match(manual, /Open-AgentRouterLogin\.ps1/);
  assert.match(manual, /Complete-AgentRouterLogin\.ps1/);
  assert.match(manual, /agentrouterAccounts/);
  assert.match(nativeLauncher, /selectedAgentRouterItems/);
  assert.match(nativeLauncher, /Agent Router 必须使用专用入口/);
  assert.match(nativeLauncher, /普通待处理窗口将跳过该站点/);
  assert.match(nativeLauncher, /\$agentRouterOrigins -notcontains \$itemOrigin/);
});

test("调度器对 Agent Router 人工交接使用专用两阶段入口", async () => {
  const scheduler = await fs.readFile(schedulerPath, "utf8");
  assert.match(scheduler, /Get-AgentRouterManualAction/);
  assert.match(scheduler, /arguments \+= @\('-ProviderOnly', '-ContinueToAgentRouter'\)/);
  assert.doesNotMatch(scheduler, /arguments \+= @\('-ProviderOnly', '-OpenProviderWhenIndeterminate'\)/);
  assert.match(scheduler, /AgentRouterOnly/);
  assert.match(scheduler, /Complete-AgentRouterLogin\.ps1/);
  assert.match(scheduler, /agentrouter-linuxdo-provider-state\.json/);
  assert.match(scheduler, /Start-ManualHandoffActions/);
  assert.doesNotMatch(scheduler, /Open-ManualLogin\.ps1.*Agent Router/);
  assert.match(scheduler, /Mode -notin @\('awaiting_manual_handoff', 'verification_ready'\)/);
  assert.match(scheduler, /无法读取进程列表，跳过 Agent Router 人工窗口启动/);
});

test("LinuxDO native session refresh is isolated, offscreen, bounded, and passive", async () => {
  const refresh = await fs.readFile(providerRefreshPath, "utf8");
  assert.match(refresh, /Resolve-AgentRouterAccountConfig/);
  assert.match(refresh, /\$account\.provider -ne 'LinuxDO'/);
  assert.match(refresh, /StartsWith\(\$dataRoot/);
  assert.match(refresh, /https:\/\/linux\.do\/login/);
  assert.match(refresh, /\[int\]\$WaitSeconds = 12/);
  assert.match(refresh, /--window-position=-32000,-32000/);
  assert.match(refresh, /ValidateRange\(5, 30\)/);
  assert.match(refresh, /CloseMainWindow\(\)/);
  assert.doesNotMatch(refresh, /WindowStyle\s+Hidden/i);
  assert.doesNotMatch(refresh, /remote-debugging-port|native-cdp|click\(/i);
});

test("Agent Router manual stages label their LinuxDO probe diagnostics", async () => {
  const manual = await fs.readFile(openPath, "utf8");
  const helper = await fs.readFile(helperPath, "utf8");
  const automatic = await fs.readFile(path.join(root, "src", "oauth-login.mjs"), "utf8");
  assert.match(helper, /'--diagnostic-stage' \$DiagnosticStage/);
  assert.match(manual, /-DiagnosticStage \$diagnosticStage/);
  assert.match(manual, /'manual_target_oauth'/);
  assert.match(automatic, /"automatic_provider"/);
  assert.match(automatic, /"automatic_target"/);
});
