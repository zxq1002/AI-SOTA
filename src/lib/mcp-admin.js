// MCP 后台聚合：共享客户端注册表 + 两个资源的授权/令牌统计。
// 列表口径只使用“现存授权记录 / 待兑换 / 最近令牌”，不把授权有效期当成“可调用”。

// 查询参数三态：缺省（不过滤）、有效单值（精确过滤）、非法/重复（空结果）。
// 不能把非法值折叠成空值，否则 ?client=%2A 会意外扩大为全量列表。
export function parseClientFilter(value) {
  if (value === undefined) return { provided: false, valid: false, value: '' };
  if (Array.isArray(value) || typeof value !== 'string') return { provided: true, valid: false, value: '' };
  const v = value.trim();
  if (!v || !/^[A-Za-z0-9_-]{1,128}$/.test(v)) return { provided: true, valid: false, value: '' };
  return { provided: true, valid: true, value: v };
}

export function sanitizeClientFilter(value) {
  const parsed = parseClientFilter(value);
  return parsed.valid ? parsed.value : '';
}

export function filterGrants(grants, clientId) {
  const list = Array.isArray(grants) ? grants : [];
  return clientId ? list.filter((grant) => grant.client_id === clientId) : list;
}

export function mergeMcpClients(briefingState, reportState) {
  const briefingClients = new Map((briefingState?.clients || []).map((c) => [c.client_id, c]));
  const reportClients = new Map((reportState?.clients || []).map((c) => [c.client_id, c]));
  const briefingGrants = briefingState?.grants || [];
  const reportGrants = reportState?.grants || [];
  const ids = new Set([...briefingClients.keys(), ...reportClients.keys()]);
  const clients = [...ids].map((id) => {
    const b = briefingClients.get(id) || {};
    const r = reportClients.get(id) || {};
    const bGrants = briefingGrants.filter((g) => g.client_id === id);
    const rGrants = reportGrants.filter((g) => g.client_id === id);
    const briefingLast = b.last_token_at || null;
    const reportLast = r.last_token_at || null;
    return {
      ...b,
      ...r,
      client_id: id,
      client_name: b.client_name || r.client_name || '',
      disabled_at: b.disabled_at ?? r.disabled_at ?? null,
      briefing_existing: bGrants.length,
      briefing_awaiting: bGrants.filter((g) => g.awaiting_exchange).length,
      briefing_last_token_at: briefingLast,
      report_existing: rGrants.length,
      report_awaiting: rGrants.filter((g) => g.awaiting_exchange).length,
      report_last_token_at: reportLast,
      last_token_at: Math.max(briefingLast || 0, reportLast || 0) || null,
      has_briefing: bGrants.length > 0,
      has_report: rGrants.length > 0,
    };
  }).sort((a, b) => (b.created_at || 0) - (a.created_at || 0));
  return { clients, briefingGrants, reportGrants };
}

export function serviceSummary(state, service) {
  const grants = state?.grants || [];
  const clientIds = new Set(grants.map((g) => g.client_id));
  const last = Math.max(0, ...(state?.clients || []).map((c) => c.last_token_at || 0));
  return {
    service,
    clients: clientIds.size,
    existing: grants.length,
    awaiting: grants.filter((g) => g.awaiting_exchange).length,
    lastTokenAt: last || null,
  };
}

export function clientsForService(clients, service) {
  return clients.filter((client) => service === 'briefing' ? client.has_briefing : client.has_report);
}
