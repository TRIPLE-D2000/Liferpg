// Sync engine: local-first. IndexedDB stays the source of truth for the UI; every change is queued in an outbox
// (db.js) and pushed here. The server (supabase/migrations) is the referee: it deduplicates by operation id,
// enforces one-completion-per-period and the never-negative Gold balance, and rejects stale devices after a reset.
import { wrap, txDone, newId, getState, exportData, newProfile } from './db.js';
import { questFromRow, rewardFromRow, completionFromRow, ledgerFromRow, redemptionFromRow, settingsFromRow, ownershipFromRow, equippedFromRow, cosmeticPurchasePayload,
  questToPayload, rewardToPayload, completionToPayload, ledgerToPayload, redemptionToPayload } from './syncOps.js';
import { goldBalance, DEFAULT_ATTRIBUTES } from './gameLogic.js';
import { itemById, SLOTS } from './cosmetics.js';
import { resetStatus, limitMessage, RESET_COOLDOWN_DAYS } from './resetPolicy.js';

const DATA = ['profile', 'attributes', 'quests', 'completions', 'currencyLedger', 'rewards', 'redemptions', 'cosmeticOwnership', 'equippedCosmetics', 'modeEvents', 'disciplineEvents', 'penalties'];
const BLOCKING = ['pending', 'inflight', 'conflict'];
const OFFLINE_RE = /failed to fetch|networkerror|network request failed|load failed|fetch failed/i;
const isOffline = (e) => !!e && (e.code === 'offline' || OFFLINE_RE.test(e.message || ''));
const isAuthProblem = (e) => !!e && (e.code === 'unauthorized' || e.code === 'expired' || e.code === '28000');

// ---- metadata ---------------------------------------------------------------------------------------------
export async function getMeta(db) {
  const rows = await wrap(db.transaction('syncMeta').objectStore('syncMeta').getAll());
  return Object.fromEntries(rows.map((r) => [r.key, r.value]));
}
export async function setMeta(db, patch) {
  const tx = db.transaction('syncMeta', 'readwrite');
  for (const [key, value] of Object.entries(patch)) tx.objectStore('syncMeta').put({ key, value });
  await txDone(tx);
}
async function addNotice(tx, text) {
  const store = tx.objectStore('syncMeta');
  const cur = (await wrap(store.get('notices'))) || { key: 'notices', value: [] };
  store.put({ key: 'notices', value: [...cur.value, { id: newId(), text, at: new Date().toISOString() }] });
}

// XP totals are DERIVED from completion history, so a sync can never award XP twice.
async function recomputeDerived(tx) {
  const comps = await wrap(tx.objectStore('completions').getAll());
  const byAttr = {}; let total = 0;
  for (const c of comps) { total += c.xpAwarded; byAttr[c.attributeId] = (byAttr[c.attributeId] || 0) + c.xpAwarded; }
  const profile = await wrap(tx.objectStore('profile').get('player_1'));
  if (profile) { profile.totalXp = total; tx.objectStore('profile').put(profile); }
  for (const a of await wrap(tx.objectStore('attributes').getAll())) tx.objectStore('attributes').put({ ...a, totalXp: byAttr[a.id] || 0 });
}

// ---- snapshot (first upload / import): deterministic op ids make re-sending harmless ------------------------
export function snapshotOps(state, { includeSettings = true } = {}) {
  const ops = []; const done = new Set();
  const op = (key, type, payload) => { if (!done.has(key)) { done.add(key); ops.push({ opId: key, type, payload }); } };
  const comp = new Map(state.completions.map((c) => [c.id, c])), red = new Map(state.redemptions.map((r) => [r.id, r]));
  if (includeSettings) op('snap:settings', 'settings.update', { display_name: state.profile.displayName, difficulty_mode: state.profile.difficultyMode, weekly_target_days: state.profile.weeklyTargetDays, avatar: state.profile.avatar ?? null, base_revision: state.profile.revision ?? 1 });
  for (const r of state.rewards) op('snap:reward:' + r.id, 'reward.upsert', rewardToPayload(r, r.revision || 0));
  for (const q of state.quests) op('snap:quest:' + q.id, 'quest.upsert', questToPayload(q, q.revision || 0));
  const ledger = [...state.currencyLedger].sort((a, b) => a.createdAt.localeCompare(b.createdAt) || b.amount - a.amount);
  const ownBy = new Map((state.cosmeticOwnership || []).map((o) => [o.itemId, o]));
  for (const l of ledger) {   // chronological, so every redemption and debit finds the Gold it needs
    const bought = l.relatedCosmeticId && l.amount < 0 && ownBy.get(l.relatedCosmeticId);
    if (bought && bought.source === 'gold') { op('snap:cosmetic:' + bought.itemId, 'cosmetic.purchase', cosmeticPurchasePayload(bought, l, null)); continue; }
    const c = l.relatedCompletionId && comp.get(l.relatedCompletionId);
    if (c) op('snap:completion:' + c.id, 'completion.add', completionToPayload(c));
    const r = l.relatedRedemptionId && red.get(l.relatedRedemptionId);
    if (r) {
      op('snap:redemption:' + r.id, 'redemption.add', redemptionToPayload(r));
      if (l.amount > 0 && r.status === 'refunded') op('snap:refund:' + r.id, 'redemption.refund', { id: r.id, refunded_at: r.refundedAt || l.createdAt });
    }
    op('snap:ledger:' + l.id, 'ledger.add', ledgerToPayload(l));
  }
  for (const c of [...state.completions].sort((a, b) => a.completedAt.localeCompare(b.completedAt))) op('snap:completion:' + c.id, 'completion.add', completionToPayload(c));
  for (const r of state.redemptions) {
    op('snap:redemption:' + r.id, 'redemption.add', redemptionToPayload(r));
    if (r.status === 'refunded') op('snap:refund:' + r.id, 'redemption.refund', { id: r.id, refunded_at: r.refundedAt || r.redeemedAt });
  }
  for (const o of state.cosmeticOwnership || []) if (o.source !== 'gold') op('snap:own:' + o.itemId, 'cosmetic.own', { item_id: o.itemId, source: o.source, price_paid: o.pricePaid, acquired_at: o.acquiredAt });
  for (const e of state.equippedCosmetics || []) op('snap:equip:' + e.slot, 'cosmetic.equip', { slot: e.slot, item_id: e.itemId, base_revision: e.revision || 0 });
  return ops;
}

// ---- first sign-in decision (pure, so it can be tested and reworded) ---------------------------------------
export function describeLink({ foreign, cloud, local }) {
  if (foreign) return { kind: 'foreign', title: 'This device has another account\'s progress', body: 'The progress saved here belongs to a different account. To protect both accounts it will not be uploaded. You can load this account\'s cloud progress instead; your current save is downloaded as a backup file first.', options: [{ id: 'cloud', label: 'Use this account\'s cloud progress', primary: true }, { id: 'cancel', label: 'Cancel and sign out' }] };
  if (!cloud.hasData && !local.hasData) return { kind: 'empty', title: 'Sync set up', body: 'Nothing to move yet. Your progress will sync from now on.', options: [{ id: 'start', label: 'Start syncing', primary: true }] };
  if (!cloud.hasData) return { kind: 'upload', title: 'Upload this device\'s progress?', body: `Your account is new. Upload the progress on this device (${local.quests} quests, ${local.completions} completions) so it is backed up and available on your other devices.`, options: [{ id: 'merge', label: 'Upload my progress', primary: true }, { id: 'later', label: 'Not now' }] };
  if (!local.hasData) return { kind: 'restore', title: 'Restore your cloud progress?', body: `Your account already has progress (${cloud.quests} quests, ${cloud.completions} completions). Load it onto this device.`, options: [{ id: 'cloud', label: 'Restore my progress', primary: true }, { id: 'later', label: 'Not now' }] };
  return { kind: 'both', title: 'Progress found on both sides', body: `This device has ${local.completions} completions and your account has ${cloud.completions}. Merging keeps everything from both; nothing is overwritten and each completion is counted once. Or use the cloud copy only (this device's save is downloaded as a backup first).`, options: [{ id: 'merge', label: 'Merge both (recommended)', primary: true }, { id: 'cloud', label: 'Use cloud progress only' }, { id: 'later', label: 'Not now' }] };
}

export class ResetError extends Error {
  constructor(code, message) { super(message); this.name = 'ResetError'; this.code = code; }
}

// hooks: test-only seams (e.g. simulate a crash between the cloud reset and the local wipe).
export function createSync({ db, auth, cloud, onData = () => {}, debounceMs = 1500, hooks = {} }) {
  let status = 'signed_out', detail = '', running = false, again = false, timer = null, resetting = false;
  const listeners = new Set();
  const set = (st, d = '') => { status = st; detail = d; listeners.forEach((f) => f({ status, detail })); };
  const queue = () => db.transaction('syncQueue').objectStore('syncQueue');
  const allOps = async () => wrap(queue().getAll());

  async function setOp(seq, patch) {
    const tx = db.transaction('syncQueue', 'readwrite');
    const row = await wrap(tx.objectStore('syncQueue').get(seq));
    if (row) tx.objectStore('syncQueue').put({ ...row, ...patch });
    await txDone(tx);
  }
  async function takePending(limit) {
    const tx = db.transaction('syncQueue', 'readwrite');
    const rows = (await wrap(tx.objectStore('syncQueue').index('byStatus').getAll('pending'))).sort((a, b) => a.seq - b.seq).slice(0, limit);
    for (const r of rows) { r.status = 'inflight'; r.attempts = (r.attempts || 0) + 1; tx.objectStore('syncQueue').put(r); }
    await txDone(tx);
    return rows;
  }
  async function restorePending(seqs) {
    const tx = db.transaction('syncQueue', 'readwrite');
    for (const seq of seqs) { const r = await wrap(tx.objectStore('syncQueue').get(seq)); if (r && r.status === 'inflight') tx.objectStore('syncQueue').put({ ...r, status: 'pending' }); }
    await txDone(tx);
  }

  async function ensureGeneration(m) {
    if (m.generation != null) return m.generation;
    const probe = await cloud.pull(null, 0, 1);               // a null generation is answered with the real one
    await setMeta(db, { generation: probe.generation });
    return probe.generation;
  }

  // Applies one result from the server for one op.
  async function handleResult(op, r) {
    const cur = await wrap(queue().get(op.seq));
    if (!cur || cur.status !== 'inflight') return false;       // already resolved (e.g. quarantined together with its completion)
    const st = r ? r.status : 'missing';
    if (st === 'applied' || st === 'duplicate') {
      const tx = db.transaction(['syncQueue', 'quests', 'rewards', 'profile'], 'readwrite');
      tx.objectStore('syncQueue').delete(op.seq);
      if (r.revision != null && op.recordKey) {
        const [kind, id] = op.recordKey.split(':');
        const store = kind === 'quest' ? 'quests' : kind === 'reward' ? 'rewards' : 'profile';
        const rec = await wrap(tx.objectStore(store).get(kind === 'quest' || kind === 'reward' ? id : 'player_1'));
        if (rec) tx.objectStore(store).put({ ...rec, revision: r.revision });
        const rows = await wrap(tx.objectStore('syncQueue').index('byRecord').getAll(op.recordKey));
        for (const row of rows) if (row.seq !== op.seq && row.status === 'pending') tx.objectStore('syncQueue').put({ ...row, payload: { ...row.payload, base_revision: r.revision } });
      }
      await txDone(tx);
      return false;
    }
    if (st === 'conflict') { await setOp(op.seq, { status: 'conflict', server: r.server, message: 'Changed on another device' }); return false; }
    if (st === 'rejected_duplicate_period') { await quarantineCompletion(op); return true; }
    if (st === 'rejected_insufficient' && op.type === 'redemption.add') { await quarantineRedemption(op); return true; }
    if (op.type === 'cosmetic.purchase' && ['rejected_already_owned', 'rejected_insufficient', 'rejected_price_mismatch', 'rejected_duplicate_key'].includes(st)) { await quarantinePurchase(op, st); return true; }
    if (st === 'rejected_deleted') {
      const tx = db.transaction(['syncQueue', 'syncMeta', 'quests'], 'readwrite');
      tx.objectStore('syncQueue').put({ ...cur, status: 'rejected', message: 'Deleted on another device' });
      tx.objectStore('quests').delete(op.payload.id);   // the other device's deletion wins; the pull skipped it while this edit was pending
      await addNotice(tx, `"${op.payload.title}" was deleted on another device, so your latest edit to it was not applied.`);
      await txDone(tx);
      return false;
    }
    await setOp(op.seq, { status: 'failed', message: r && r.message ? r.message : `Server answered: ${st}` });
    return false;
  }

  async function markRelated(tx, match, message) {
    for (const row of await wrap(tx.objectStore('syncQueue').getAll())) if (match(row)) tx.objectStore('syncQueue').put({ ...row, status: 'rejected', message });
  }
  // The same quest+period was already completed on another device: keep the server's record, set this duplicate aside.
  async function quarantineCompletion(op) {
    const id = op.payload.id;
    const tx = db.transaction(['completions', 'currencyLedger', 'profile', 'attributes', 'syncQueue', 'syncMeta'], 'readwrite');
    const c = await wrap(tx.objectStore('completions').get(id));
    if (c) {
      tx.objectStore('completions').delete(id);
      for (const l of await wrap(tx.objectStore('currencyLedger').index('byCompletion').getAll(id))) tx.objectStore('currencyLedger').delete(l.id);
    }
    await markRelated(tx, (r) => (r.type === 'completion.add' && r.payload.id === id) || (r.type === 'ledger.add' && r.payload.related_completion_id === id), 'Counted once: completed on another device first');
    if (c) await recomputeDerived(tx);
    await addNotice(tx, `You completed "${op.payload.quest_title_snapshot}" for the same period on two devices, so it was counted once. No XP or Gold was added twice.`);
    await txDone(tx);
  }
  // Two devices spent the same Gold: the first redemption wins, the other is undone locally (nothing was charged on the server).
  async function quarantineRedemption(op) {
    const id = op.payload.id;
    const tx = db.transaction(['redemptions', 'currencyLedger', 'syncQueue', 'syncMeta'], 'readwrite');
    tx.objectStore('redemptions').delete(id);
    for (const l of await wrap(tx.objectStore('currencyLedger').index('byRedemption').getAll(id))) tx.objectStore('currencyLedger').delete(l.id);
    await markRelated(tx, (r) => (r.payload.id === id && r.type.startsWith('redemption.')) || (r.type === 'ledger.add' && r.payload.related_redemption_id === id), 'Not enough Gold across devices');
    await addNotice(tx, `Could not redeem "${op.payload.reward_title_snapshot}": the Gold was already spent on another device. Nothing was charged.`);
    await txDone(tx);
  }

  // A purchase the server refused (already owned elsewhere, Gold spent elsewhere, outdated price): undo it locally. Nothing was charged on the server.
  async function quarantinePurchase(op, why) {
    const itemId = op.payload.item_id, name = (itemById(itemId) || { name: 'an item' }).name;
    const tx = db.transaction(['cosmeticOwnership', 'currencyLedger', 'equippedCosmetics', 'syncQueue', 'syncMeta'], 'readwrite');
    tx.objectStore('cosmeticOwnership').delete(itemId);                   // (an item owned elsewhere is re-added by the next pull)
    tx.objectStore('currencyLedger').delete(op.payload.ledger_id);
    if (why !== 'rejected_already_owned') {
      const slot = (itemById(itemId) || {}).slot;
      const eq = slot ? await wrap(tx.objectStore('equippedCosmetics').get(slot)) : null;
      if (eq && eq.itemId === itemId) tx.objectStore('equippedCosmetics').delete(eq.slot);
      await markRelated(tx, (r) => r.type === 'cosmetic.equip' && r.payload.item_id === itemId, 'The item was not purchased');
    }
    const cur = await wrap(tx.objectStore('syncQueue').get(op.seq));
    if (cur) tx.objectStore('syncQueue').put({ ...cur, status: 'rejected', message: why });
    await addNotice(tx, why === 'rejected_already_owned' ? `You already own "${name}" (bought on another device), so you were not charged again.`
      : why === 'rejected_price_mismatch' ? `"${name}" changed price, so the purchase was cancelled. Nothing was charged. You can try again from the Style tab.`
      : `Could not buy "${name}": the Gold was already spent on another device. Nothing was charged.`);
    await txDone(tx);
  }

  async function applyChanges(changes) {
    const tx = db.transaction(DATA.concat('syncQueue'), 'readwrite');
    const blocked = new Set((await wrap(tx.objectStore('syncQueue').getAll())).filter((r) => BLOCKING.includes(r.status) && r.recordKey).map((r) => r.recordKey));
    let touched = false, changed = false;
    const S = (n) => tx.objectStore(n);
    for (const { table, row } of changes) {
      if (table === 'settings') {
        if (blocked.has('settings')) continue;
        const p = await wrap(S('profile').get('player_1')); S('profile').put({ ...p, ...settingsFromRow(row) }); changed = true;
      } else if (table === 'quests') {
        if (blocked.has('quest:' + row.id)) continue;
        const local = await wrap(S('quests').get(row.id));
        if (row.deleted_at) { if (local) { S('quests').delete(row.id); changed = true; } continue; }
        const server = questFromRow(row);
        if (!local || server.revision >= (local.revision || 0)) {
          const merged = { ...(local || {}), ...server };                 // keep this device's own fields (deadlines, reminders)
          if (local && local.status === 'abandoned' && server.status === 'archived') merged.status = 'abandoned';   // the server stores "abandoned" as archived for now
          S('quests').put(merged); changed = true;
        }
      } else if (table === 'completions') {
        if (await wrap(S('completions').get(row.id))) continue;
        if (await wrap(S('completions').index('byQuestPeriod').get([row.quest_id, row.period_key]))) continue;   // local duplicate: resolved on push
        S('completions').add(completionFromRow(row)); touched = changed = true;
      } else if (table === 'ledger') {
        if (await wrap(S('currencyLedger').get(row.id))) continue;
        if (await wrap(S('currencyLedger').index('byTransactionKey').get(row.transaction_key))) continue;
        S('currencyLedger').add(ledgerFromRow(row)); changed = true;
      } else if (table === 'rewards') {
        if (blocked.has('reward:' + row.id)) continue;
        const local = await wrap(S('rewards').get(row.id)), server = rewardFromRow(row);
        if (!local || server.revision >= (local.revision || 0)) { S('rewards').put(server); changed = true; }
      } else if (table === 'redemptions') {
        const local = await wrap(S('redemptions').get(row.id)), server = redemptionFromRow(row);
        if (!local) { S('redemptions').add(server); changed = true; }
        else if (local.status !== 'refunded' && server.status === 'refunded') { S('redemptions').put({ ...local, status: 'refunded', refundedAt: server.refundedAt }); changed = true; }
      } else if (table === 'ownership') {
        if (!(await wrap(S('cosmeticOwnership').get(row.item_id)))) { S('cosmeticOwnership').add(ownershipFromRow(row)); changed = true; }
      } else if (table === 'equipped') {
        if (blocked.has('equip:' + row.slot)) continue;
        const local = await wrap(S('equippedCosmetics').get(row.slot)), server = equippedFromRow(row);
        if (!local || server.revision >= (local.revision || 0)) { S('equippedCosmetics').put(server); changed = true; }
      }   // other tables (discipline) are handled by later versions of the app
    }
    if (touched) await recomputeDerived(tx);
    await txDone(tx);
    return changed;
  }

  async function pullAll() {
    let changed = false;
    for (let page = 0; page < 200; page++) {
      const m = await getMeta(db);
      const gen = await ensureGeneration(m);
      const r = await cloud.pull(gen, m.cursor || 0, 500);
      if (r.status === 'stale_generation') return { stale: true, changed, generation: r.generation };
      if (await applyChanges(r.changes)) changed = true;
      await setMeta(db, { cursor: r.cursor, lastSyncAt: new Date().toISOString(), ...(r.last_reset_at ? { lastResetAt: r.last_reset_at } : {}) });
      if (!r.has_more) break;
    }
    return { stale: false, changed };
  }

  async function pushAll() {
    let changed = false, repull = false;
    for (let round = 0; round < 500; round++) {
      const batch = await takePending(100);
      if (!batch.length) break;
      const m = await getMeta(db);
      let res;
      try { res = await cloud.push(m.deviceId, await ensureGeneration(m), batch.map((o) => ({ op_id: o.opId, type: o.type, payload: o.payload }))); }
      catch (e) { await restorePending(batch.map((b) => b.seq)); throw e; }   // outcome unknown: the same op ids are retried safely
      if (res.status === 'stale_generation') { await restorePending(batch.map((b) => b.seq)); return { stale: true, changed, generation: res.generation }; }
      const byId = new Map(res.results.map((x) => [x.op_id, x]));
      for (const op of batch) { const r = byId.get(op.opId); if (await handleResult(op, r)) { changed = true; repull = true; } else if (r && r.status !== 'applied' && r.status !== 'duplicate') repull = true; }
    }
    // Rows skipped during an earlier pull (because a local change was pending or a duplicate existed) must be read again.
    // Applying the same record twice is harmless, so a full re-read from the start is the safe choice.
    if (repull) await setMeta(db, { cursor: 0 });
    return { stale: false, changed };
  }

  async function settle() {
    const ops = await allOps();
    if (ops.some((o) => o.status === 'conflict')) return set('conflict', 'A change was made on two devices. Choose which to keep.');
    if (ops.some((o) => o.status === 'failed')) return set('failed', 'Some changes could not be synced.');
    set('synced');
  }

  async function run() {
    if (resetting) return status;
    if (running) { again = true; return status; }
    running = true;
    try {
      do {
        again = false;
        set('syncing');
        let user;
        try { user = await auth.requireUser(); }
        catch (e) { set(e.code === 'unavailable' ? 'offline' : 'signed_out'); return status; }
        let m = await getMeta(db);
        if (m.pendingWipe) { await completePendingReset(); m = await getMeta(db); }
        if (m.linkedUserId !== user.id) { set('needs_setup'); return status; }
        if (m.snapshotPending) {   // a backup was imported: upload it (safe: deterministic op ids)
          const tx = db.transaction(['syncQueue', 'syncMeta'], 'readwrite');
          for (const o of snapshotOps(await getState(db))) tx.objectStore('syncQueue').add({ opId: o.opId, type: o.type, payload: o.payload, recordKey: null, status: 'pending', attempts: 0, createdAt: new Date().toISOString() });
          tx.objectStore('syncMeta').put({ key: 'snapshotPending', value: false });
          await txDone(tx);
        }
        await restoreInflight();
        // A newer reset generation means the account was reset elsewhere: this device's old data (and any queued
        // changes from before the reset) must never be uploaded. Clear it, keep a backup, then sync fresh.
        const a = await pullAll(); if (a.stale) { await adoptReset(a.generation); again = true; continue; }
        const b = await pushAll(); if (b.stale) { await adoptReset(b.generation); again = true; continue; }
        const c = await pullAll(); if (c.stale) { await adoptReset(c.generation); again = true; continue; }
        await settle();
        if (a.changed || b.changed || c.changed) onData();
      } while (again);
    } catch (e) {
      if (isOffline(e)) set('offline');
      else if (isAuthProblem(e)) set('signed_out');
      else set('failed', e && e.message ? e.message : 'Sync failed.');
    } finally { running = false; }
    return status;
  }
  async function restoreInflight() {
    const tx = db.transaction('syncQueue', 'readwrite');
    for (const r of await wrap(tx.objectStore('syncQueue').index('byStatus').getAll('inflight'))) tx.objectStore('syncQueue').put({ ...r, status: 'pending' });
    await txDone(tx);
  }

  async function inspectLink() {
    const user = await auth.requireUser();
    const m = await getMeta(db);
    const probe = await cloud.pull(null, 0, 1);
    const gen = probe.generation, cloudCounts = { quests: 0, completions: 0, ledger: 0, rewards: 0, ownership: 0 };
    let cursor = 0;
    for (let page = 0; page < 200; page++) {
      const r = await cloud.pull(gen, cursor, 1000);
      for (const ch of r.changes) { if (ch.table === 'quests' && !ch.row.deleted_at) cloudCounts.quests++; else if (cloudCounts[ch.table] !== undefined) cloudCounts[ch.table]++; }
      cursor = r.cursor;
      if (!r.has_more) break;
    }
    const s = await getState(db);
    const local = { quests: s.quests.length, completions: s.completions.length, ledger: s.currencyLedger.length, rewards: s.rewards.length, ownership: s.cosmeticOwnership.length };
    return { user, generation: gen, foreign: !!m.linkedUserId && m.linkedUserId !== user.id,
      cloud: { ...cloudCounts, hasData: Object.values(cloudCounts).some((n) => n > 0) }, local: { ...local, hasData: Object.values(local).some((n) => n > 0) } };
  }

  // choice: 'merge' | 'start' (upload / link) or 'cloud' (replace this device with the cloud copy, after a backup).
  async function link(choice, info) {
    if (choice === 'merge' || choice === 'start') {
      if (info.foreign) throw new Error('This device holds another account\'s progress; it cannot be uploaded.');
      const ops = snapshotOps(await getState(db), { includeSettings: !info.cloud.hasData });
      const tx = db.transaction(['syncQueue', 'syncMeta'], 'readwrite');
      tx.objectStore('syncQueue').clear();
      for (const o of ops) tx.objectStore('syncQueue').add({ opId: o.opId, type: o.type, payload: o.payload, recordKey: null, status: 'pending', attempts: 0, createdAt: new Date().toISOString() });
      for (const [key, value] of Object.entries({ linkedUserId: info.user.id, generation: info.generation, cursor: 0, snapshotPending: false })) tx.objectStore('syncMeta').put({ key, value });
      await txDone(tx);
      return { backupJson: null };
    }
    if (choice === 'cloud') {
      const backupJson = JSON.stringify(await exportData(db), null, 2);
      const tx = db.transaction([...DATA, 'syncQueue', 'syncMeta'], 'readwrite');
      for (const n of ['quests', 'completions', 'currencyLedger', 'rewards', 'redemptions', 'syncQueue', 'cosmeticOwnership', 'equippedCosmetics', 'modeEvents', 'disciplineEvents', 'penalties']) tx.objectStore(n).clear();
      for (const a of await wrap(tx.objectStore('attributes').getAll())) tx.objectStore('attributes').put({ ...a, totalXp: 0 });
      const p = await wrap(tx.objectStore('profile').get('player_1'));
      const fresh = new Date().toISOString();
      tx.objectStore('profile').put({ ...newProfile(fresh), createdAt: p.createdAt, displayName: p.displayName });
      tx.objectStore('modeEvents').add({ id: newId(), mode: 'normal', at: fresh });
      for (const [key, value] of Object.entries({ linkedUserId: info.user.id, generation: info.generation, cursor: 0, snapshotPending: false, lastLocalBackup: { at: new Date().toISOString(), json: backupJson } })) tx.objectStore('syncMeta').put({ key, value });
      await txDone(tx);
      return { backupJson };
    }
    throw new Error('Unknown choice');
  }

  async function attention() {
    const ops = await allOps(), m = await getMeta(db);
    return { conflicts: ops.filter((o) => o.status === 'conflict'), failed: ops.filter((o) => o.status === 'failed'),
      rejected: ops.filter((o) => o.status === 'rejected'), notices: m.notices || [], staleBackup: m.staleBackup || null, lastResetAt: m.lastResetAt || null, pending: ops.filter((o) => o.status === 'pending' || o.status === 'inflight').length };
  }
  async function dismissNotice(id) { const m = await getMeta(db); await setMeta(db, { notices: (m.notices || []).filter((n) => n.id !== id) }); }
  async function retryFailed() {
    const tx = db.transaction('syncQueue', 'readwrite');
    for (const r of await wrap(tx.objectStore('syncQueue').index('byStatus').getAll('failed'))) tx.objectStore('syncQueue').put({ ...r, status: 'pending', message: undefined });
    await txDone(tx);
    return run();
  }
  async function resolveConflict(seq, choice) {
    const tx = db.transaction(['syncQueue', 'quests', 'rewards', 'profile', 'equippedCosmetics'], 'readwrite');
    const op = await wrap(tx.objectStore('syncQueue').get(seq));
    if (!op || op.status !== 'conflict') { await txDone(tx); return; }
    if (choice === 'theirs') {
      const s = op.server;
      if (op.type === 'quest.upsert') { if (s.deleted_at) tx.objectStore('quests').delete(s.id); else tx.objectStore('quests').put(questFromRow(s)); }
      else if (op.type === 'reward.upsert') tx.objectStore('rewards').put(rewardFromRow(s));
      else if (op.type === 'settings.update') { const p = await wrap(tx.objectStore('profile').get('player_1')); tx.objectStore('profile').put({ ...p, ...settingsFromRow(s) }); }
      else if (op.type === 'cosmetic.equip') tx.objectStore('equippedCosmetics').put(equippedFromRow(s));
      tx.objectStore('syncQueue').delete(seq);
    } else {
      tx.objectStore('syncQueue').put({ ...op, opId: newId(), status: 'pending', server: undefined, message: undefined, payload: { ...op.payload, base_revision: op.server.revision } });
    }
    await txDone(tx);
    onData();
    return run();
  }

  // ---- Reset Account ------------------------------------------------------------------------------------
  // Replaces every local gameplay record with a fresh default save. One transaction: it either completes or changes nothing.
  async function wipeLocal(generation, { linkedUserId = null, staleBackup = null } = {}) {
    const tx = db.transaction([...DATA, 'syncQueue', 'syncMeta'], 'readwrite');
    for (const n of ['quests', 'completions', 'currencyLedger', 'rewards', 'redemptions', 'syncQueue', 'attributes', 'profile', 'cosmeticOwnership', 'equippedCosmetics', 'modeEvents', 'disciplineEvents', 'penalties']) tx.objectStore(n).clear();
    const now = new Date().toISOString();
    tx.objectStore('profile').add(newProfile(now));
    tx.objectStore('modeEvents').add({ id: newId(), mode: 'normal', at: now });
    DEFAULT_ATTRIBUTES.forEach((a) => tx.objectStore('attributes').add({ ...a, totalXp: 0 }));
    const meta = tx.objectStore('syncMeta');
    const next = { generation, cursor: 0, snapshotPending: false, notices: [] };
    if (linkedUserId) next.linkedUserId = linkedUserId;
    for (const [key, value] of Object.entries(next)) meta.put({ key, value });
    meta.delete('pendingWipe'); meta.delete('lastLocalBackup');
    if (staleBackup) meta.put({ key: 'staleBackup', value: staleBackup }); else meta.delete('staleBackup');
    await txDone(tx);
  }

  // Another device reset the account. Keep a backup of what was here, clear this device, and carry on with the new generation.
  async function adoptReset(generation) {
    const m = await getMeta(db);
    const s = await getState(db);
    const hadData = s.quests.length + s.completions.length + s.rewards.length + s.currencyLedger.length + s.cosmeticOwnership.length > 0;
    await wipeLocal(generation, { linkedUserId: m.linkedUserId, staleBackup: hadData ? { at: new Date().toISOString(), json: JSON.stringify(await exportData(db)) } : null });
    const tx = db.transaction('syncMeta', 'readwrite');
    await addNotice(tx, hadData
      ? 'Your account was reset on another device, so this device was cleared to match. A backup of what was here is saved under Profile, Data backup.'
      : 'Your account was reset on another device, so this device was refreshed to match.');
    await txDone(tx);
    onData();
  }

  // Finishes a reset whose cloud step succeeded but whose local wipe was interrupted (e.g. the app was closed).
  async function completePendingReset() {
    const m = await getMeta(db);
    if (!m.pendingWipe) return false;
    await wipeLocal(m.pendingWipe.generation, { linkedUserId: m.pendingWipe.userId });
    onData();
    return true;
  }

  async function resetAccount({ confirmation } = {}) {
    if (confirmation !== 'RESET') throw new ResetError('confirmation', 'Type RESET exactly to confirm.');
    if (resetting) throw new ResetError('busy', 'A reset is already in progress.');
    resetting = true; clearTimeout(timer);
    try {
      for (let i = 0; i < 100 && running; i++) await new Promise((r) => setTimeout(r, 50));   // let an in-flight sync finish
      const m = await getMeta(db);
      const limit = resetStatus(m.lastResetAt, Date.now());   // at most one reset every 30 days (the server enforces it too)
      if (!limit.allowed) throw new ResetError('limit', limitMessage(limit.availableAt));
      let user = null;
      try { user = await auth.requireUser(); }
      catch (e) {   // an account is linked to this device: it must be verified, or the cloud copy would bring everything back
        if (m.linkedUserId) throw new ResetError(e.code === 'unauthorized' ? 'signin' : 'offline', e.code === 'unauthorized' ? 'Sign in to reset your account, so your other devices cannot bring old progress back.' : 'Reconnect to the internet to reset your account, so your other devices cannot bring old progress back.');
      }
      if (!user) { await wipeLocal(null, {}); await setMeta(db, { lastResetAt: new Date().toISOString() }); return { status: 'ok', scope: 'local' }; }   // never linked: nothing in the cloud to reset
      const gen = await ensureGeneration(m).catch((e) => { throw isOffline(e) ? new ResetError('offline', 'Reconnect to the internet to reset your account.') : e; });
      let r;
      try { r = await cloud.reset(gen); }
      catch (e) {   // the cloud step failed: nothing was erased anywhere
        if (isOffline(e)) throw new ResetError('offline', 'Could not reach the cloud, so nothing was reset. Your progress is untouched.');
        if (isAuthProblem(e)) throw new ResetError('signin', 'Sign in again to reset your account. Nothing was reset.');
        throw e;
      }
      if (r.status === 'stale_generation') return { status: 'stale', generation: r.generation };   // changed elsewhere since this device last synced
      if (r.status === 'too_soon') {                                                                // the server's clock says it is too soon: remember the date and stop
        await setMeta(db, { lastResetAt: new Date(Date.parse(r.available_at) - RESET_COOLDOWN_DAYS * 86400000).toISOString() });
        throw new ResetError('limit', limitMessage(r.available_at));
      }
      await setMeta(db, { pendingWipe: { generation: r.generation, userId: user.id }, lastResetAt: r.last_reset_at || new Date().toISOString() });         // survives a crash between the two steps
      try {
        if (hooks.beforeLocalWipe) await hooks.beforeLocalWipe();
        await wipeLocal(r.generation, { linkedUserId: user.id });
      } catch (e) { throw new ResetError('local_cleanup', 'Your cloud account was reset, but clearing this device was interrupted. It will finish automatically when you reopen the app.'); }
      return { status: 'ok', scope: 'cloud', generation: r.generation };
    } finally { resetting = false; }
  }
  async function discardStaleBackup() {
    const tx = db.transaction('syncMeta', 'readwrite'); tx.objectStore('syncMeta').delete('staleBackup'); await txDone(tx);
  }

  return {
    resetAccount, completePendingReset, discardStaleBackup,
    getStatus: () => ({ status, detail }),
    subscribe(fn) { listeners.add(fn); return () => listeners.delete(fn); },
    run, inspectLink, link, attention, dismissNotice, retryFailed, resolveConflict, goldBalance: async () => goldBalance((await getState(db)).currencyLedger),
    onLocalChange() { clearTimeout(timer); timer = setTimeout(() => { run(); }, debounceMs); },
  };
}
