export const SCRIPT_SPEC_KEYS = ["file", "function", "python", "env", "workers", "timeoutSeconds"] as const;
export const SCRIPT_CHECK_KEYS = [...SCRIPT_SPEC_KEYS, "value", "language", "config"] as const;
