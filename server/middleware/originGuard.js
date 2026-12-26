const STATE_CHANGING_METHODS = new Set(["POST", "PUT", "PATCH", "DELETE"]);

function normalizeOrigin(value) {
  if (typeof value !== "string" || value.length === 0) return null;
  try {
    const parsed = new URL(value);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    return parsed.origin;
  } catch {
    return null;
  }
}

function createOriginGuard(clientOrigin = process.env.CLIENT_ORIGIN || "http://localhost:5173") {
  const expectedOrigin = normalizeOrigin(clientOrigin);
  if (!expectedOrigin) throw new Error("CLIENT_ORIGIN must be a valid HTTP(S) origin URL");

  return function originGuard(req, res, next) {
    if (!STATE_CHANGING_METHODS.has(req.method.toUpperCase())) return next();

    const requestOrigin = normalizeOrigin(req.get("Origin"));
    if (!requestOrigin || requestOrigin !== expectedOrigin) {
      return res.status(403).json({ error: "Request origin is not allowed." });
    }
    return next();
  };
}

module.exports = { createOriginGuard, normalizeOrigin, STATE_CHANGING_METHODS };
