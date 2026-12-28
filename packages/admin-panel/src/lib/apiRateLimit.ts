/**
 * BCP → Einstellungen → Sicherheit: API rate limit fields (pure, 9.4).
 * Defaults equal the ServerSettings schema defaults (api-gateway lib/api-rate-limit.ts).
 */

export interface RateLimitForm {
  apiRateLimitEnabled: boolean;
  apiRateLimitWindowMin: number;
  apiRateLimitPerIp: number;
  apiRateLimitPerUser: number;
}

export const API_RATE_LIMIT_FORM_DEFAULTS: RateLimitForm = {
  apiRateLimitEnabled: true,
  apiRateLimitWindowMin: 15,
  apiRateLimitPerIp: 500,
  apiRateLimitPerUser: 3000,
};

/** Pure: the form values from the settings response (missing fields → defaults). */
export function rateLimitForm(cfg: Partial<RateLimitForm>): RateLimitForm {
  const d = API_RATE_LIMIT_FORM_DEFAULTS;
  return {
    apiRateLimitEnabled: cfg.apiRateLimitEnabled ?? d.apiRateLimitEnabled,
    apiRateLimitWindowMin: cfg.apiRateLimitWindowMin ?? d.apiRateLimitWindowMin,
    apiRateLimitPerIp: cfg.apiRateLimitPerIp ?? d.apiRateLimitPerIp,
    apiRateLimitPerUser: cfg.apiRateLimitPerUser ?? d.apiRateLimitPerUser,
  };
}

const ENV_VARS: Record<keyof RateLimitForm, string> = {
  apiRateLimitEnabled: 'API_RATE_LIMIT_ENABLED',
  apiRateLimitWindowMin: 'API_RATE_LIMIT_WINDOW_MIN',
  apiRateLimitPerIp: 'API_RATE_LIMIT_PER_IP',
  apiRateLimitPerUser: 'API_RATE_LIMIT_PER_USER',
};

/** Pure: the environment variable that sets the field instead of the stored value (shown read-only), or null. */
export function rateLimitEnvVar(overrides: readonly string[] | undefined, field: keyof RateLimitForm): string | null {
  return (overrides ?? []).includes(field) ? ENV_VARS[field] : null;
}
