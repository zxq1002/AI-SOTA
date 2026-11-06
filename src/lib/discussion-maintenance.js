// 议题与模型校验共用维护状态；损坏的控制状态不能被解释为正常运行。
export function readDiscussionMaintenanceGate(db) {
  const gate = { mode: 'normal', gateRevision: '1', maintenanceGeneration: 1, validationRunId: null, allowlist: [] };
  const rawGate = db.getMeta('discussion_maintenance_gate');
  if (rawGate) {
    try {
      const parsed = JSON.parse(rawGate);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('invalid gate');
      Object.assign(gate, parsed);
    } catch {
      return { ...gate, mode: 'maintenance', allowlist: [] };
    }
  }
  const rawGen = db.getMeta('discussion_maintenance_generation');
  if (rawGen) {
    const generation = Number(rawGen);
    if (!Number.isSafeInteger(generation) || generation < 1) return { ...gate, mode: 'maintenance', allowlist: [] };
    gate.maintenanceGeneration = generation;
  }
  const mode = db.getMeta('discussion_maintenance_mode') || gate.mode;
  if (mode === 'normal' || mode === 'maintenance') return { ...gate, mode };
  if (mode !== 'validation' || typeof gate.validationRunId !== 'string' || !gate.validationRunId.trim() || !Array.isArray(gate.allowlist)) {
    return { ...gate, mode: 'maintenance', allowlist: [] };
  }
  const now = Date.now();
  gate.allowlist = gate.allowlist.filter((item) => item && typeof item === 'object'
    && /^[0-9a-f]{64}$/i.test(item.configDigest || '') && Date.parse(item.expiresAt) > now);
  return { ...gate, mode: 'validation' };
}
