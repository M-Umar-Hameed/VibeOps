const PATTERNS: RegExp[] = [
  /\bsk-[A-Za-z0-9_-]{16,}/g,
  /\bpa-[A-Za-z0-9_-]{16,}/g,
  /\bBearer\s+[A-Za-z0-9._~+/-]{20,}=*/g,
  // ponytail: an unterminated PEM block is masked to chunk end, since its END line may be in the next chunk.
  /-----BEGIN [A-Z ]*PRIVATE KEY-----(?:[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----|[\s\S]*)/g,
  /\bgh[pousr]_[A-Za-z0-9]{36,}/g,
  /\bgithub_pat_[A-Za-z0-9_]{22,}/g,
  /\bglpat-[A-Za-z0-9_-]{20,}/g,
  /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/g,
  /\bAIza[A-Za-z0-9_-]{35}/g,
  /\bxox[bpasr]-[A-Za-z0-9-]{10,}/g,
  /\bxapp-[A-Za-z0-9-]{10,}/g,
  /\b(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{16,}/g,
  /\bwhsec_[A-Za-z0-9]{16,}/g,
  /\bnpm_[A-Za-z0-9]{36}/g,
  /\bhf_[A-Za-z0-9]{30,}/g,
  // JWT: must stay after the Bearer pattern so "Bearer <jwt>" still becomes "[redacted]" whole.
  /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g,
  // URL password, also without a user name; a password equal to the user name is not a secret.
  /(?<=\b[a-z][a-z0-9+.-]*:\/\/([^\s:/@]*):)(?!\1@|password@|\[redacted\])[^\s@/$<{}`"'][^\s@/]{2,}(?=@)/g,
  // Known limit: a letters-only value after a name is not masked (keeps slugs and identifiers unmasked).
  /(?<=\b(?:(?:[A-Z0-9]+_)+KEY|(?:[A-Z0-9]+_)*(?:TOKEN|SECRET|PASSWORD|PASSWD)|(?:[a-z0-9]+_)*(?:password|passwd|secret|api_?key|access_token|auth_token))(?:=|: |["']?\s*[:=]\s*["'`]))(?![$<]|process\.env|\[redacted\]|(?:[a-z]+[-_])+[a-z]*\d?(?![^\s"'`;,]))(?![\w.]{0,64}\()(?=[^\s"'`]{0,64}\d)[^\s"'`]{8,}/g,
];
const KEY_FIELD = /("(?:apiKey|api_key|token|secret)"\s*:\s*")[^"]+(")/gi;

// Literal values of agent env vars named *_PASSWORD/_TOKEN/_SECRET/_KEY, registered
// at spawn/config load. Values under 4 chars are skipped: masking "1" would shred output.
// ponytail: process-global, capped at 256 (oldest dropped) since every run adds a
// fresh VIBEOPS_RUN_TOKEN; a long-lived process forgets old run tokens first.
export const SECRET_ENV_NAME = /_(PASSWORD|TOKEN|SECRET|KEY)$/;
const ENV_CAP = 256;
const envValues = new Set<string>();

export function registerEnvSecrets(env: Record<string, string | undefined> | undefined): void {
  if (!env) return;
  for (const [k, v] of Object.entries(env)) {
    if (!SECRET_ENV_NAME.test(k) || !v || v.length < 4) continue;
    envValues.delete(v);
    envValues.add(v);
    if (envValues.size > ENV_CAP) envValues.delete(envValues.values().next().value!);
  }
}

// Values of secret settings: never dropped, unlike the run tokens above.
const savedValues = new Set<string>();
export function registerSavedSecret(value: string): void {
  if (value.length >= 8) savedValues.add(value);
}

export function redactSecrets(chunk: string): string {
  let out = chunk;
  for (const v of [...savedValues, ...envValues].sort((a, b) => b.length - a.length)) out = out.split(v).join("[redacted]");
  for (const p of PATTERNS) out = out.replace(p, "[redacted]");
  return out.replace(KEY_FIELD, "$1[redacted]$2");
}

// Redacted previews of every secret-pattern hit in `text`. Empty => clean.
// Used by the branch secret scan; redactSecrets() only masks, it can't report.
function preview(s: string): string { return s.slice(0, 8) + "…"; }
export function findSecrets(text: string): string[] {
  const hits: string[] = [];
  for (const p of PATTERNS) for (const m of text.matchAll(p)) hits.push(preview(m[0]));
  for (const m of text.matchAll(KEY_FIELD)) hits.push(preview(m[0]));
  return hits;
}
