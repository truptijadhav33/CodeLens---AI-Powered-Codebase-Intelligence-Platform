const REDACTED = "[REDACTED]";
const PLACEHOLDER_RE = /^(?:your[-_ ]|replace[-_ ]?me|changeme|change[-_ ]?this|example|sample|dummy|test|<.*?>|\$\{.*\}|\*{3,}|x{3,})/i;

function redactValue(value) {
  const trimmed = value.trim();
  return PLACEHOLDER_RE.test(trimmed) ? value : REDACTED;
}

function redactSecrets(text) {
  if (typeof text !== "string" || text.length === 0) return text;

  let out = text;

  // Private keys, including their encoded body, must never be persisted or sent on.
  out = out.replace(
    /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g,
    REDACTED
  );

  // Credentials embedded in database / service URLs.
  out = out.replace(/(\b[a-z][a-z0-9+.-]*:\/\/[^\s/:@]+:)([^\s/@]+)(@)/gi, `$1${REDACTED}$3`);

  // Common bearer, JWT, and provider-issued token/key formats.
  out = out.replace(/\b(Bearer\s+)[A-Za-z0-9._~+\/-]+=*/gi, `$1${REDACTED}`);
  out = out.replace(/\beyJ[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}\b/g, REDACTED);
  out = out.replace(/\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/g, REDACTED);
  out = out.replace(/\bAIza[0-9A-Za-z_-]{20,}\b/g, REDACTED);
  out = out.replace(/\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/g, REDACTED);
  out = out.replace(/\bnpm_[A-Za-z0-9]{20,}\b/g, REDACTED);
  out = out.replace(/\bsk-[A-Za-z0-9_-]{20,}\b/g, REDACTED);

  // Secret-bearing assignments in common env/config/code syntax.
  const assignment = /((?:^|[\s,{;])(?:export\s+)?["']?(?:[A-Z0-9_.-]*(?:API[_-]?KEY|ACCESS[_-]?KEY(?:[_-]?ID)?|SECRET|TOKEN|PASSWORD|PASSWD|PRIVATE[_-]?KEY|CLIENT[_-]?SECRET|AUTH[_-]?TOKEN|CREDENTIALS?)[A-Z0-9_.-]*)["']?\s*[:=]\s*)(["']?)([^\s,;"'`)}]+)(["']?)/gim;
  out = out.replace(assignment, (_match, prefix, openingQuote, value, closingQuote) => {
    const safeValue = redactValue(value);
    return `${prefix}${openingQuote}${safeValue}${closingQuote}`;
  });

  return out;
}

module.exports = { redactSecrets, REDACTED };
