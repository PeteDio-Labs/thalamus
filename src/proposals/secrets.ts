// These two read like ordinary code, such as `token: string`, so source files are not held to them.
const ASSIGNMENT = /(token|secret|password|passwd|api[_-]?key|_key|-key|authorization)(_id)?["']?\s*[:=]\s*["']?[^\s<>"'&]{6,}/i;
const NEAR_TOKEN = /\btoken\b[^\n]{0,60}?(?<![A-Za-z0-9_-])(?=[A-Za-z0-9_-]*[0-9])(?=[A-Za-z0-9_-]*[A-Za-z])[A-Za-z0-9_-]{20}(?![A-Za-z0-9_-])/i;

/**
 * Text shaped like a secret. Ported from `SECRET_PATTERNS` in petedio-pm's `plane_desk.py`, plus quoted JSON
 * keys, URL passwords and more lab token shapes. A backstop, not complete detection.
 */
export const SECRETS = [
  /\btskey-[A-Za-z0-9-]{10,}\b/,
  /-----BEGIN [A-Z ]*PRIVATE KEY/,
  /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/,
  /\bhv[sbr]\.[A-Za-z0-9_-]{16,}/,
  /\b(ghp|gho|ghu|ghs|ghr|github_pat)_[A-Za-z0-9_]{20,}/,
  /\bsk-ant-[A-Za-z0-9_-]{10,}/,
  /\b(AKIA|ASIA)[A-Z0-9]{16}\b/,
  /\bbearer\s+[A-Za-z0-9._~+/=-]{8,}/i,
  ASSIGNMENT,
  NEAR_TOKEN,
  /:\/\/[^\s/:@]*:[^\s/@]+@/,
  /TOKENS\s*=\s*["']?[A-Za-z0-9_-]+[:=][^\s,]{12,}/, // a name=token or name:token list
  /\bplane_api_[A-Za-z0-9]{16,}/,
  /\b[MNO][A-Za-z0-9_-]{23,}\.[A-Za-z0-9_-]{6}\.[A-Za-z0-9_-]{27,}/, // Discord bot token
  /<ApiKey>[^<]{8,}<\/ApiKey>/i,
  /![A-Za-z0-9_-]+=[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i, // Proxmox API token
  /\b[A-Fa-f0-9]{41,}\b/,
  /(?=[A-Za-z0-9+/_-]*[A-Z])(?=[A-Za-z0-9+/_-]*[a-z])(?=[A-Za-z0-9+/_-]*[0-9])\b[A-Za-z0-9+/_-]{40,}/,
];

/** The patterns that name a credential by its own shape. Safe to hold source code to. */
export const SHAPED = SECRETS.filter((p) => p !== ASSIGNMENT && p !== NEAR_TOKEN);
