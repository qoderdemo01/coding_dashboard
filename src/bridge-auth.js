import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { ProjectError, ROLE_NAMES, safeUrl } from './project-tasks.js';

const digest = (value) => createHash('sha256').update(value).digest();
const matches = (value, expected) => typeof value === 'string' && timingSafeEqual(digest(value), expected);
function requireLocalRequest(req) {
  if (!['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.socket?.remoteAddress)) {
    throw new ProjectError('LOCAL_CONTROL_LOOPBACK_REQUIRED', 403);
  }
  const host = req.headers.host;
  if (typeof host !== 'string' || !/^(127\.0\.0\.1|localhost|\[::1\])(?::[0-9]{1,5})?$/i.test(host)) {
    throw new ProjectError('LOCAL_CONTROL_HOST_DENIED', 403);
  }
  try { new URL(`http://${host}`); } catch { throw new ProjectError('LOCAL_CONTROL_HOST_DENIED', 403); }
  if (req.headers['sec-fetch-site'] === 'cross-site' || (req.headers.origin
    && req.headers.origin !== `http://${host}` && req.headers.origin !== `https://${host}`)) {
    throw new ProjectError('ORIGIN_DENIED', 403);
  }
}
export class BridgeAuth {
  constructor({ controlToken, agents = [], localControl = false }) {
    if (typeof controlToken !== 'string' || controlToken.length < 32) throw new ProjectError('CONTROL_TOKEN_REQUIRED');
    if (typeof localControl !== 'boolean') throw new ProjectError('INVALID_LOCAL_CONTROL');
    this.localControl = localControl;
    this.controlHash = digest(controlToken);
    this.sessions = new Map();
    this.agents = agents.map((agent) => {
      if (typeof agent.token !== 'string' || agent.token.length < 32 || !/^[a-f0-9]{12}$/.test(agent.wakerId)
        || !Array.isArray(agent.projectIds) || !agent.projectIds.length
        || agent.projectIds.some((id) => !/^[a-f0-9]{32}$/.test(id))
        || !Array.isArray(agent.roles) || !agent.roles.length || agent.roles.some((role) => !ROLE_NAMES.includes(role))) {
        throw new ProjectError('INVALID_BRIDGE_IDENTITY');
      }
      return { wakerId: agent.wakerId, projectIds: agent.projectIds, roles: agent.roles,
        consoleOrigin: agent.consoleOrigin ? new URL(safeUrl(agent.consoleOrigin, { local: true })).origin : null,
        tokenHash: digest(agent.token) };
    });
    const hashes = [this.controlHash.toString('hex'), ...this.agents.map((agent) => agent.tokenHash.toString('hex'))];
    if (new Set(hashes).size !== hashes.length) throw new ProjectError('DUPLICATE_BRIDGE_CREDENTIAL');
  }
  login(token) {
    if (!matches(token, this.controlHash)) throw new ProjectError('AUTH_REQUIRED', 401);
    if (this.sessions.size >= 100) this.sessions.clear();
    const value = randomBytes(32).toString('hex');
    this.sessions.set(value, Date.now() + 8 * 60 * 60 * 1000);
    return value;
  }
  authenticate(req, agentOnly = false) {
    if (this.localControl && !agentOnly) requireLocalRequest(req);
    const bearer = req.headers.authorization?.match(/^Bearer (\S+)$/)?.[1];
    if (!agentOnly && matches(bearer, this.controlHash)) return { kind: 'control' };
    if (!agentOnly) {
      const cookie = req.headers.cookie?.match(/(?:^|;\s*)dashboard_session=([a-f0-9]{64})(?:;|$)/)?.[1];
      if (cookie && (this.sessions.get(cookie) ?? 0) > Date.now()) return { kind: 'control' };
    }
    for (const agent of this.agents) if (matches(bearer, agent.tokenHash)) return { ...agent, kind: 'agent' };
    if (this.localControl && !agentOnly && !req.headers.authorization) return { kind: 'control' };
    throw new ProjectError('AUTH_REQUIRED', 401);
  }
  control(principal) { if (principal.kind !== 'control') throw new ProjectError('CONTROL_ACCESS_REQUIRED', 403); }
  scoped(principal, projectId, role = null) {
    if (principal.kind !== 'agent' || !principal.projectIds.includes(projectId) || (role && !principal.roles.includes(role))) {
      throw new ProjectError('BRIDGE_SCOPE_DENIED', 403);
    }
  }
}
