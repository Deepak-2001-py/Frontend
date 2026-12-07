// The caller's address for rate limiting: the leftmost X-Forwarded-For entry (Render's proxy adds it),
// else the socket address. The leftmost entry can be forged by the client, so limits keyed on it are
// secondary to per-account limits (backend/CLASS_CODE_PLAN.md O7).
export const clientIp = (req) => req.get('x-forwarded-for')?.split(',')[0].trim() || req.ip || 'unknown'
