// stdout is the ACP channel: log to stderr only.
export const log = (...a: unknown[]) => console.error("[dots-acp]", ...a);
