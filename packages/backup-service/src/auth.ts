/**
 * Bearer-token authentication of the backup-service (audit F11). The token
 * signature alone is not enough: like caldav-server and jmap-server, a token
 * of a revoked session (logout, password change, admin revoke) or of a
 * deactivated account is refused, and the role comes from the database — a
 * demoted admin loses access at once, not when the token expires. Backups are
 * an organisation-wide area (docs/rbac.md): an admin limited to domains
 * (AdminScope rows) never reaches the admin routes.
 */
import { verifyAccessToken, createLogger, type JwtPayload } from '@coremail/core';
import { prisma } from '@coremail/storage';
import { isAccessTokenRevokedShared, mfaEnrolmentRefusal } from '@coremail/storage/auth';
import { isBackupAdmin } from './http-utils.js';

const log = createLogger('backup:auth');

/** The authenticated caller, with the role and scope read from the database. */
export interface BackupCaller {
  userId: string;
  role: string;
  /** true when the admin role is limited to domains (AdminScope rows). */
  scoped: boolean;
}

export type AuthOutcome =
  | { ok: true; caller: BackupCaller }
  | { ok: false; status: 401 | 403 | 503; body: Record<string, unknown> };

interface StoredUser { active: boolean; role: string; scopeCount: number }

/** The lookups authentication needs (replaceable in tests). */
export interface AuthDeps {
  verify(token: string): JwtPayload | null;
  isRevoked(payload: JwtPayload): Promise<boolean>;
  loadUser(userId: string): Promise<StoredUser | null>;
  enrolmentRefusal(userId: string, mfaVerified: boolean | undefined): Promise<{ status: 403 | 503; body: Record<string, unknown> } | null>;
}

const defaultDeps: AuthDeps = {
  verify: verifyAccessToken,
  isRevoked: (p) => isAccessTokenRevokedShared(p.sub, p.iat, p.sessionId, p.iatMs),
  loadUser: async (userId) => {
    const u = await prisma.user.findUnique({
      where: { id: userId },
      select: { active: true, role: true, _count: { select: { adminScopes: true } } },
    });
    return u ? { active: u.active, role: u.role, scopeCount: u._count.adminScopes } : null;
  },
  enrolmentRefusal: mfaEnrolmentRefusal,
};

const UNAUTHORIZED = { ok: false, status: 401, body: { error: 'Invalid token' } } as const;

/** Authenticates an `Authorization: Bearer …` header. Database errors fail closed (503). */
export async function authenticateBackupRequest(header: string, deps: AuthDeps = defaultDeps): Promise<AuthOutcome> {
  if (!header.startsWith('Bearer ')) return { ok: false, status: 401, body: { error: 'Authorization required' } };
  const payload = deps.verify(header.slice(7));
  if (!payload) return UNAUTHORIZED;
  try {
    if (await deps.isRevoked(payload)) return { ok: false, status: 401, body: { error: 'Session revoked', code: 'SESSION_REVOKED' } };
    const user = await deps.loadUser(payload.sub);
    if (!user?.active) return UNAUTHORIZED;
    // 10.5: a session that must enrol a second factor first is for the enrolment only
    const enrolment = await deps.enrolmentRefusal(payload.sub, payload.mfaVerified);
    if (enrolment) return { ok: false, ...enrolment };
    return { ok: true, caller: { userId: payload.sub, role: user.role, scoped: user.scopeCount > 0 && user.role !== 'ORGANIZATION_MANAGEMENT' } };
  } catch (err) {
    log.error({ err, userId: payload.sub }, 'Backup authentication check failed');
    return { ok: false, status: 503, body: { error: 'Authentication temporarily unavailable' } };
  }
}

/** May `caller` use the backup admin route `method path`? Domain-scoped admins never may. */
export function mayUseBackupAdmin(caller: BackupCaller, method: string, path: string): boolean {
  return !caller.scoped && isBackupAdmin(caller.role, method, path);
}
