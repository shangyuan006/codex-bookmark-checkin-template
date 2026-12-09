import { piggoCalendarRule } from './piggo-calendar.mjs';
import { configuredRetainedLoginRule } from './retained-credential-login.mjs';
import { configuredIdleUnlockRule } from './idle-unlock.mjs';
import { getSamePageManualRule } from './same-page-checkin.mjs';
import { getConfiguredSequentialActionRule } from './sequential-action-rules.mjs';
import { configuredSavedLoginSessionRule } from './saved-login-session.mjs';
import { configuredBearerCheckinRule } from './bearer-checkin.mjs';
import { unsignedRecoveryPolicy } from './unsigned-recovery.mjs';
import { getConfiguredPreCheckinNavigationRule } from './pre-checkin-navigation.mjs';

// Reuse the runtime parsers without importing the browser runner. Errors are
// reduced to fixed codes: origins and rule values stay private.
export function validateRuntimeRules(config, add) {
  const parsers = {
    preCheckinNavigationRules: (target, value) => getConfiguredPreCheckinNavigationRule(target, target.origin, value),
    piggoCalendarRules: piggoCalendarRule,
    retainedLoginRules: configuredRetainedLoginRule,
    idleUnlockRules: configuredIdleUnlockRule,
    samePageManualCheckinRules: getSamePageManualRule,
    sequentialActionRules: getConfiguredSequentialActionRule,
    savedLoginSessionRules: (target, value) => configuredSavedLoginSessionRule(target.origin, value),
    bearerCheckinRules: (target, value) => configuredBearerCheckinRule(target.origin, value),
    unsignedSubmissionRecoveryRules: unsignedRecoveryPolicy,
    siteCycleRules: (target, value) => new Intl.DateTimeFormat('en-CA', {
      timeZone: value.siteCycleRules[target.origin].timeZone ?? 'Asia/Shanghai',
    }),
  };
  for (const [name, parse] of Object.entries(parsers)) {
    const rules = config[name];
    if (!rules || typeof rules !== 'object' || Array.isArray(rules)) continue;
    for (const [origin, raw] of Object.entries(rules)) {
      const field = name + '.[origin]';
      try {
        const related = config.relatedCandidateUrls?.[origin] ?? [];
        const target = { origin, allowedOrigins: [origin, ...related.map(value => new URL(value).origin)] };
        const parsed = parse(target, config);
        if (name === 'samePageManualCheckinRules' && parsed?.sequentialActionType) {
          const steps = getConfiguredSequentialActionRule(target, config)?.steps;
          if (steps?.length !== 1 || steps[0].actionType !== parsed.sequentialActionType
            || new URL(steps[0].url).origin !== origin || new URL(steps[0].url).pathname !== parsed.expectedPath) {
            add(field, 'sequential_rule_mismatch');
          }
          if (parsed.authenticatedActionFallback && (!steps?.[0]?.dailyCheckin
            || steps[0].statusCheck?.reader !== 'page_daily_rewards' || steps[0].statusCheck.pageFallback !== true
            || steps[0].statusCheck.transport !== 'context_get')) add(field, 'reward_rule_mismatch');
        }
        if (name === 'unsignedSubmissionRecoveryRules' && raw?.enabled === true
          && !getConfiguredSequentialActionRule(target, config)?.steps.some(step => step.actionType === raw.actionType)) {
          add(field, 'sequential_rule_mismatch');
        }
      } catch { add(field, 'invalid_rule'); }
    }
  }
}
