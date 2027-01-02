export function redact(value: string) {
  return value
    .replace(/-----BEGIN [^-]*PRIVATE KEY-----[\s\S]*?-----END [^-]*PRIVATE KEY-----/gi, "[REDACTED PRIVATE KEY]")
    .replace(/(authorization\s*:\s*bearer\s+|\b(?:token|password|secret|api[_-]?key|private[_-]?key)\s*[=:]\s*)([^\s,;]+)/gi, "$1[REDACTED]")
    .replace(/\b(?:tfr?|sk|gh[opusr])_[A-Za-z0-9_-]+\b/g, "[REDACTED]")
    .replace(/([a-z][a-z0-9+.-]*:\/\/)[^\s/@:]+:[^\s/@]+@/gi, "$1[REDACTED]@")
    .slice(0, 10_000);
}
