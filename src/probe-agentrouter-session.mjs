import { loadRuntimeConfig } from './runtime-config.mjs';
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  getConfiguredReauthAccounts,
  inspectConfiguredReauthLogin,
  inspectConfiguredReauthRecovery,
  classifyReauthSessionAfterOAuthFailure,
} from "./reauth-checkin.mjs";
import { oauthRetryBudgetBinding, inspectOAuthRetryBudget } from './oauth-retry-budget.mjs';

const rootDirectory = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const originArgument = process.argv[2];
const accountKey = String(process.argv[3] ?? "").trim();

function print(status) {
  process.stdout.write(`${JSON.stringify({ status })}\n`);
}

try {
  const origin = new URL(originArgument).origin;
  const config = await loadRuntimeConfig(rootDirectory);
  const rawRule = config.reauthCheckinRules?.[origin];
  const target = {
    origin,
    candidates: [rawRule?.pageUrl ?? origin],
    allowedOrigins: [origin],
  };
  const account = getConfiguredReauthAccounts(target, config)
    .find((candidate) => candidate.accountKey === accountKey);
  if (!account) throw new Error("configured Agent Router account was not found");
  const recovery = await inspectConfiguredReauthRecovery(account);
  if (process.argv.includes("--recovery-state")) {
    const budget = await inspectOAuthRetryBudget(oauthRetryBudgetBinding(account, recovery.previous));
    process.stdout.write(`${JSON.stringify({ action: recovery.action, ...budget })}\n`);
  } else if (recovery.action === "complete") {
    print("already_signed");
  } else if (recovery.action !== "resume") {
    print("needs_attention");
  } else {
    const login = await inspectConfiguredReauthLogin({
      ...config,
      automationUserDataDir: account.automationUserDataDir,
    }, account);
    print(classifyReauthSessionAfterOAuthFailure(login, recovery.previous)?.status ?? "needs_attention");
  }
} catch {
  print("needs_attention");
  process.exitCode = 2;
}
