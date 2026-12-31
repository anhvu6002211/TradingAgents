// Server-only discovery. Neither the URL nor the credential can be supplied by the UI.
export async function vilaoModelIds(apiKey, request = fetch) {
  if (!apiKey?.trim()) throw Error('Missing ViLao credential');
  const res = await request('https://api.vilao.ai/v1/models', {
    headers:{Authorization:`Bearer ${apiKey}`}, redirect:'error', cache:'no-store',
    signal:AbortSignal.timeout(10000),
  });
  if (!res.ok) throw Error('ViLao discovery failed');
  const {data} = await res.json();
  if (!Array.isArray(data) || data.length > 5000) throw Error('Invalid ViLao model list');
  return [...new Set(data.map(row => row?.id).filter(id => typeof id === 'string' &&
    /^[A-Za-z0-9][A-Za-z0-9_.@:/+-]{0,199}$/.test(id) && !id.includes(apiKey)))].sort();
}

// A position read that began before an order operation finished cannot clear
// the model switch lock. Keep this independent of execution permissions.
export function modelPositionGuard() {
  let generation = 0, confirmed = -1;
  return {
    begin: () => generation,
    invalidate() { generation++; },
    confirm(ticket) { if (ticket === generation) confirmed = ticket; },
    checked: timestamp => confirmed === generation ? timestamp : 0,
  };
}

// One synchronous check for both the displayed reason and the final selection.
// Keep disk checks lazy while the Desk is running. Only literal true permits a switch.
export function fullModelGate({paused, analyzing, autoEntry, autoPositionManagement, emergencyStop,
  uncertain, stopping, writing, reviewTask, managing, locked, pending, limitFile, positions, checked}) {
  if (!paused) return 'pause';
  if (analyzing) return 'analysis';
  if (autoEntry) return 'auto';
  if (autoPositionManagement) return 'management';
  if (emergencyStop) return 'emergency';
  if (uncertain) return 'uncertain';
  if (stopping) return 'stopping';
  if (writing) return 'writing';
  if (reviewTask) return 'review';
  if (managing()) return 'managing';
  if (locked()) return 'orderLock';
  if (pending() || limitFile()) return 'limit';
  if (positions.length !== 0) return 'positions';
  const age = Date.now() - checked;
  if (!(checked > 0 && age >= 0 && age <= 25_000)) return 'stale';
  return true;
}

// An explicit startup preference is still a normal, revision-bound selection.
// Never run an analysis on the bootstrap model if Astra cannot be selected.
export async function selectAstraDefault(pool, gate, readAgain) {
  const target = 'gpt-6.3-astra';
  function requireIdle() {
    const reason = gate();
    if (reason !== true) throw Error(`Astra blocked: ${reason || 'locked'}`);
  }
  requireIdle();
  const before = pool.status();
  if (before.catalog !== 'unloaded' || !await pool.refresh(before.revision)) throw Error('Astra blocked: catalog');
  const catalog = pool.status();
  if (catalog.catalog !== 'loaded' || !catalog.choices.includes(target)) throw Error('Astra blocked: catalog');
  // Discovery can take seconds. Read the account and positions again before selecting.
  await readAgain();
  requireIdle();
  if (!pool.select(target, catalog.revision)) throw Error('Astra blocked: selection');
}

// A supplied launch list narrows the provider list; it never grants access by itself.
export function fullModelPool(initial, extra, createClient, idle, discover, onEvent) {
  const allowed = [...new Set([initial, ...(extra ? extra.split(',') : [])])];
  if (allowed.length > 12 || allowed.some(id => typeof id !== 'string' || id.length > 120 ||
    !/^[a-zA-Z0-9][a-zA-Z0-9_.-]*\/[a-zA-Z0-9][a-zA-Z0-9_.@-]*$/.test(id))) {
    throw Error('Expected up to 12 explicit provider/model IDs');
  }
  function make(id) {
    const client = createClient(id);
    if (client.model !== id) throw Error('Unexpected model route');
    return client;
  }
  const fixed = discover ? null : new Map(allowed.map(id => [id,make(id)]));
  let current = initial, active = fixed?.get(initial) ?? make(initial), revision = 0;
  let choices = discover ? [] : allowed, catalog = discover ? 'unloaded' : 'fixed';
  let expires = 0;
  function status() {
    if (catalog === 'loaded' && Date.now() >= expires) {
      choices = []; catalog = 'expired'; revision++;
    }
    const gate = choices.some(id => id !== current) && idle();
    return {current, choices:[...choices], revision, catalog, ready:gate === true,
      ...(typeof gate === 'string' ? {lockReason:gate} : {})};
  }
  return {
    client: () => active,
    status,
    async refresh(expected) {
      if (!discover || catalog === 'loading' || expected !== revision) return false;
      catalog = 'loading'; choices = []; revision++;
      try {
        const ids = await discover();
        choices = extra ? ids.filter(id => allowed.includes(id)) : ids;
        catalog = 'loaded'; expires = Date.now()+600000;
      } catch {
        catalog = 'failed';
      }
      revision++;
      onEvent?.(catalog === 'loaded' ? 'catalog-refreshed' : 'catalog-refresh-failed');
      return true;
    },
    // Keep a loaded catalog from expiring under a running desk: refresh shortly before
    // the 10-minute expiry. Discovery is a plain model-list read; it never touches the
    // current model, automation flags or any order path. Returns true when a refresh
    // was started. A failed refresh leaves catalog='failed' for the operator to retry.
    maybeRefresh(now = Date.now()) {
      if (!discover || catalog !== 'loaded' || expires - now > 120000) return false;
      void this.refresh(revision);
      return true;
    },
    select(id, expected) {
      if (!status().ready || !choices.includes(id) || id === current || expected !== revision) return false;
      const next = fixed?.get(id) ?? make(id);
      active = next; current = id; revision++;
      return true;
    },
  };
}
