// 两个接收层共用授权链与访问令牌的数据库校验，最终写事务仍须重新读取。
export function validBriefingOAuthGrant(db, grant, { now, resource } = {}) {
  return Boolean(
    grant &&
      grant.revoked_at === null &&
      (resource === undefined || grant.resource === resource) &&
      grant.idle_expires_at > now &&
      grant.absolute_expires_at > now &&
      db.get('SELECT disabled_at FROM briefing_oauth_clients WHERE client_id=:id', { id: grant.client_id })
        ?.disabled_at === null,
  );
}

export function readBriefingOAuthAccess(db, tokenHash, now) {
  const token = db.get('SELECT * FROM briefing_oauth_tokens WHERE token_hash=:hash', { hash: tokenHash });
  if (
    !token ||
    token.kind !== 'access' ||
    token.revoked_at !== null ||
    token.consumed_at !== null ||
    !(token.expires_at > now)
  )
    return null;
  const grant = db.get('SELECT * FROM briefing_oauth_grants WHERE grant_id=:id', { id: token.grant_id });
  if (!validBriefingOAuthGrant(db, grant, { now })) return null;
  const scopes = (token.scope ?? grant.scope).split(' ');
  const allowed = grant.scope.split(' ');
  if (
    !scopes.length ||
    scopes.some((scope) => !['briefings:submit', 'briefings:read-own'].includes(scope) || !allowed.includes(scope))
  )
    return null;
  return { token, grant, scopes };
}
