// IndexedDB wrapper: schema, seeding, atomic completion, backup/restore.
import { questToPayload, completionToPayload, ledgerToPayload, rewardToPayload, redemptionToPayload, settingsToPayload, cosmeticPurchasePayload, recordKeyOf } from './syncOps.js';
import { itemById, SLOTS } from './cosmetics.js';
import { settingsOf, validateDeadline, planFor, countRepeats, buildEvent, buildPenalty, detectDeadlineEvents, settlePenalties, allocateRecovery,
  clearCost, forgivenessAvailable, INTENSITIES, DEFAULT_TRIGGERS, DAY, HOUR } from './discipline.js';
import { validateReminder } from './reminders.js';
import { validateName, validateAvatar } from './profile.js';
import { EFFORT_TIERS, QUEST_TYPES, MODES, DEFAULT_ATTRIBUTES, RECURRING, periodKeyFor, xpForTier, goldAwardFor, goldBalance, validateReward } from './gameLogic.js';

export const DB_NAME = 'life_rpg';
export const DB_VERSION = 6;
export const BACKUP_SCHEMA_VERSION = 5; // backup file format (the local sync stores are not part of a backup)
export const EXPORT_FORMAT_VERSION = 1;
const STORES = ['profile', 'attributes', 'quests', 'completions', 'currencyLedger', 'rewards', 'redemptions', 'cosmeticOwnership', 'equippedCosmetics', 'modeEvents', 'disciplineEvents', 'penalties'];

export class DuplicateCompletionError extends Error {
  constructor() { super('Already completed for this period.'); this.name = 'DuplicateCompletionError'; }
}
export class InsufficientGoldError extends Error {
  constructor(have, need) { super(`Not enough Gold: you have ${have}, this costs ${need}.`); this.name = 'InsufficientGoldError'; }
}
export class AlreadyOwnedError extends Error {
  constructor() { super('You already own this item.'); this.name = 'AlreadyOwnedError'; }
}
export class NotOwnedError extends Error {
  constructor() { super('You do not own this item yet.'); this.name = 'NotOwnedError'; }
}
export class RestModeError extends Error {
  constructor() { super('Penalties are paused while you rest. You can review this when you are back.'); this.name = 'RestModeError'; }
}
export class ForgivenessUnavailableError extends Error {
  constructor(nextAt) { super('Forgiveness was used recently. It becomes available again later.'); this.name = 'ForgivenessUnavailableError'; this.nextAt = nextAt; }
}
export class DuplicateRedemptionError extends Error {
  constructor() { super('This redemption was already processed.'); this.name = 'DuplicateRedemptionError'; }
}
export class AlreadyRefundedError extends Error {
  constructor() { super('This redemption has already been refunded.'); this.name = 'AlreadyRefundedError'; }
}
export class BackupValidationError extends Error {
  constructor(msg) { super(msg); this.name = 'BackupValidationError'; }
}

export const wrap = (req) => new Promise((res, rej) => { req.onsuccess = () => res(req.result); req.onerror = () => rej(req.error); });
export const txDone = (tx) => new Promise((res, rej) => {
  tx.oncomplete = () => res();
  tx.onabort = () => rej(tx.error || new Error('Transaction aborted'));
});
export const newId = () => (crypto.randomUUID ? crypto.randomUUID() : Date.now().toString(36) + Math.random().toString(36).slice(2));

export function openDatabase(name = DB_NAME) {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(name, DB_VERSION);
    req.onupgradeneeded = (e) => {
      const db = req.result, tx = req.transaction, old = e.oldVersion;
      // Backfill helper: rewrites existing rows in place; never clears or recreates a store.
      const backfill = (store, fn) => {
        const cur = tx.objectStore(store).openCursor();
        cur.onsuccess = () => { const c = cur.result; if (!c) return; const v = fn(c.value); if (v) c.update(v); c.continue(); };
      };
      if (old < 1) { // Phase 1 schema
        db.createObjectStore('profile', { keyPath: 'id' });
        db.createObjectStore('attributes', { keyPath: 'id' });
        db.createObjectStore('quests', { keyPath: 'id' });
        const c = db.createObjectStore('completions', { keyPath: 'id' });
        c.createIndex('byQuestPeriod', ['questId', 'periodKey'], { unique: true });
        c.createIndex('byCompletedAt', 'completedAt');
      }
      if (old < 3) { // Phase 3: Gold ledger, rewards, redemptions
        const l = db.createObjectStore('currencyLedger', { keyPath: 'id' });
        l.createIndex('byTransactionKey', 'transactionKey', { unique: true });
        l.createIndex('byCompletion', 'relatedCompletionId');
        l.createIndex('byRedemption', 'relatedRedemptionId');
        l.createIndex('byCreatedAt', 'createdAt');
        const r = db.createObjectStore('rewards', { keyPath: 'id' });
        r.createIndex('byCreatedAt', 'createdAt');
        const d = db.createObjectStore('redemptions', { keyPath: 'id' });
        d.createIndex('byRewardId', 'rewardId');
        d.createIndex('byRedeemedAt', 'redeemedAt');
      }
      if (old < 4) { // Cloud sync: durable outbox + sync metadata (device id, link state, cursor, notices)
        const q = db.createObjectStore('syncQueue', { keyPath: 'seq', autoIncrement: true });
        q.createIndex('byOpId', 'opId', { unique: true });
        q.createIndex('byRecord', 'recordKey');
        q.createIndex('byStatus', 'status');
        db.createObjectStore('syncMeta', { keyPath: 'key' });
      }
      if (old < 5) { // Cosmetics: what you own, and what is equipped in each slot
        db.createObjectStore('cosmeticOwnership', { keyPath: 'itemId' });
        db.createObjectStore('equippedCosmetics', { keyPath: 'slot' });
      }
      if (old < 6) { // Discipline + reminders: a log of mode changes, immutable events, and penalties
        const m = db.createObjectStore('modeEvents', { keyPath: 'id' }); m.createIndex('byAt', 'at');
        const ev = db.createObjectStore('disciplineEvents', { keyPath: 'id' }); ev.createIndex('bySource', 'sourceId'); ev.createIndex('byOccurred', 'occurredAt');
        const pn = db.createObjectStore('penalties', { keyPath: 'id' }); pn.createIndex('byStatus', 'status'); pn.createIndex('byEvent', 'eventId');
        if (old >= 1) { // existing players: Discipline stays OFF, and the mode log starts from the current mode
          const r = tx.objectStore('profile').get('player_1');
          r.onsuccess = () => { const p = r.result; if (p) m.add({ id: newId(), mode: p.difficultyMode || 'normal', at: p.createdAt || new Date().toISOString() }); };
        }
      }
      // Backfill existing rows ONCE per store (two cursors on one store would overwrite each other).
      // Old completions are never touched, so no retroactive Gold is created.
      if (old >= 1 && old < 6) {
        backfill('profile', (p) => {
          const n = { ...p };
          if (n.weeklyTargetDays === undefined) n.weeklyTargetDays = 4;
          if (n.revision === undefined) n.revision = 1;
          if (n.disciplineEnabled === undefined) n.disciplineEnabled = false;          // OFF by default for everyone who already plays
          if (n.disciplineIntensity === undefined) n.disciplineIntensity = 'standard';
          if (n.disciplineTriggers === undefined) n.disciplineTriggers = { ...DEFAULT_TRIGGERS };
          if (n.disciplineEnabledAt === undefined) n.disciplineEnabledAt = null;
          return JSON.stringify(n) !== JSON.stringify(p) ? n : null;
        });
        backfill('quests', (q) => {
          const n = { ...q };
          if (n.updatedAt === undefined) n.updatedAt = n.createdAt;
          if (n.isGoldEligible === undefined) n.isGoldEligible = true;
          if (n.revision === undefined) n.revision = 0;
          return n.updatedAt !== q.updatedAt || n.isGoldEligible !== q.isGoldEligible || n.revision !== q.revision ? n : null;
        });
        if (old >= 3) backfill('rewards', (r) => (r.revision === undefined ? { ...r, revision: 0 } : null));
      }
    };
    req.onsuccess = () => { req.result.onversionchange = () => req.result.close(); /* let another tab upgrade or delete */ seedIfEmpty(req.result).then(() => ensureDeviceId(req.result)).then(() => resolve(req.result), reject); };
    req.onerror = () => reject(req.error);
  });
}

export const newProfile = (now) => ({
  id: 'player_1', displayName: 'Player', avatar: null, totalXp: 0, difficultyMode: 'normal', weeklyTargetDays: 4, revision: 1, createdAt: now, updatedAt: now,
  disciplineEnabled: false, disciplineIntensity: 'standard', disciplineTriggers: { ...DEFAULT_TRIGGERS }, disciplineEnabledAt: null,
});

async function seedIfEmpty(db) {
  const tx = db.transaction(['profile', 'attributes', 'modeEvents'], 'readwrite');
  const existing = await wrap(tx.objectStore('profile').get('player_1'));
  if (!existing) {
    const now = new Date().toISOString();
    tx.objectStore('profile').add(newProfile(now));
    tx.objectStore('modeEvents').add({ id: newId(), mode: 'normal', at: now });
    DEFAULT_ATTRIBUTES.forEach((a) => tx.objectStore('attributes').add({ ...a, totalXp: 0 }));
  }
  await txDone(tx);
}

async function ensureDeviceId(db) {
  const tx = db.transaction('syncMeta', 'readwrite');
  if (!(await wrap(tx.objectStore('syncMeta').get('deviceId')))) tx.objectStore('syncMeta').put({ key: 'deviceId', value: newId() });
  await txDone(tx);
}

// Outbox: queue one sync operation INSIDE the caller's transaction, so a change and its sync record commit or fail together.
// Edits to the same record while still unsent are coalesced into the one pending op (keeping its original base revision).
export function enqueueOp(tx, type, payload) {
  const q = tx.objectStore('syncQueue');
  const recordKey = recordKeyOf(type, payload);
  const add = () => q.add({ opId: newId(), type, payload, recordKey, status: 'pending', attempts: 0, createdAt: new Date().toISOString() });
  if (!recordKey) return add();
  let target = null;
  const req = q.index('byRecord').openCursor(IDBKeyRange.only(recordKey));
  req.onsuccess = () => {
    const c = req.result;
    if (c) { if (c.value.status === 'pending') target = c.value; c.continue(); return; }
    if (!target) return add();
    // Merge into the still-unsent op by writing it back under its own key (a moved cursor cannot be updated).
    if (type === 'quest.delete' || type === 'quest.upsert' || type === 'reward.upsert' || type === 'cosmetic.equip') {
      q.put({ ...target, type, payload: { ...payload, base_revision: target.payload.base_revision } });
    } else if (type === 'settings.update') {
      q.put({ ...target, payload: { ...target.payload, ...payload, base_revision: target.payload.base_revision } });
    } else add();
  };
}

export async function getState(db) {
  const tx = db.transaction(STORES, 'readonly');
  const [profiles, attributes, quests, completions, currencyLedger, rewards, redemptions, cosmeticOwnership, equippedCosmetics, modeEvents, disciplineEvents, penalties] =
    await Promise.all(STORES.map((st) => wrap(tx.objectStore(st).getAll())));
  return { profile: profiles[0], attributes, quests, completions, currencyLedger, rewards, redemptions, cosmeticOwnership, equippedCosmetics, modeEvents, disciplineEvents, penalties };
}

export async function createQuest(db, { title, finishCondition = '', type, effortTier, attributeId, isGoldEligible = true, deadlineAt = null, reminder = null, isRecovery = false }) {
  title = (title || '').trim();
  if (!title) throw new Error('Title is required.');
  if (!QUEST_TYPES[type]) throw new Error('Unknown quest type.');
  const xpReward = xpForTier(effortTier);
  const tx = db.transaction(['attributes', 'quests', 'syncQueue', 'profile'], 'readwrite');
  if (!(await wrap(tx.objectStore('attributes').get(attributeId)))) { tx.abort(); throw new Error('Unknown attribute.'); }
  const quest = { id: newId(), title, finishCondition: (finishCondition || '').trim(), type, effortTier, attributeId, xpReward, status: 'active', isGoldEligible: !!isGoldEligible, createdAt: new Date().toISOString() };
  quest.updatedAt = quest.createdAt; quest.revision = 0;
  const nowMs = Date.now();
  try {
    const dl = validateDeadline({ type, deadlineAt, nowMs, enabled: settingsOf(await wrap(tx.objectStore('profile').get('player_1'))).enabled });
    Object.assign(quest, { deadlineAt: dl, deadlineConsent: !!dl, deadlineSetAt: dl ? quest.createdAt : null, deadlineExcused: null, reminder: validateReminder({ type, reminder, nowMs }) });
    if (isRecovery) quest.isRecovery = true;
  } catch (e) { tx.abort(); throw e; }
  tx.objectStore('quests').add(quest);
  enqueueOp(tx, 'quest.upsert', questToPayload(quest, 0));
  await txDone(tx);
  return quest;
}

const abortWith = (tx, msg) => { tx.abort(); throw new Error(msg); };

// Edits change the quest definition only. Past completions keep their own snapshots.
export async function updateQuest(db, id, f) {
  const has = (k) => f[k] !== undefined;
  if (has('title') && !String(f.title).trim()) throw new Error('Title is required.');
  if (has('type') && !QUEST_TYPES[f.type]) throw new Error('Unknown quest type.');
  if (has('effortTier')) xpForTier(f.effortTier);
  const tx = db.transaction(['attributes', 'quests', 'syncQueue', 'profile'], 'readwrite');
  const q = await wrap(tx.objectStore('quests').get(id));
  if (!q) abortWith(tx, 'Quest not found.');
  if (has('attributeId') && !(await wrap(tx.objectStore('attributes').get(f.attributeId)))) abortWith(tx, 'Unknown attribute.');
  const next = { ...q, updatedAt: new Date().toISOString() };
  if (has('title')) next.title = String(f.title).trim();
  if (has('finishCondition')) next.finishCondition = String(f.finishCondition).trim();
  if (has('type')) next.type = f.type;
  if (has('attributeId')) next.attributeId = f.attributeId;
  if (has('effortTier')) { next.effortTier = f.effortTier; next.xpReward = xpForTier(f.effortTier); }
  if (has('isGoldEligible')) next.isGoldEligible = !!f.isGoldEligible;
  if (RECURRING.has(next.type) && next.status === 'completed') next.status = 'active'; // recurring quests are never "completed"
  const nowMs = Date.now(), enabled = settingsOf(await wrap(tx.objectStore('profile').get('player_1'))).enabled;
  const clearDeadline = () => Object.assign(next, { deadlineAt: null, deadlineConsent: false, deadlineSetAt: null, deadlineExcused: null });
  try {
    if (RECURRING.has(next.type)) clearDeadline();                                   // daily and weekly quests cannot carry a deadline
    else if (has('deadlineAt') && (f.deadlineAt || null) !== (q.deadlineAt || null)) {
      if (q.deadlineAt && Date.parse(q.deadlineAt) <= nowMs) throw new Error('That deadline has already passed and cannot be changed.');
      const dl = validateDeadline({ type: next.type, deadlineAt: f.deadlineAt, nowMs, enabled });
      if (dl) Object.assign(next, { deadlineAt: dl, deadlineConsent: true, deadlineSetAt: next.updatedAt, deadlineExcused: null }); else clearDeadline();
    }
    if (has('reminder')) next.reminder = validateReminder({ type: next.type, reminder: f.reminder, nowMs });
    else if (next.reminder && next.reminder.kind !== (next.type === 'daily' ? 'daily' : next.type === 'weekly' ? 'weekly' : 'once')) next.reminder = null;   // type changed: the old reminder no longer fits
  } catch (e) { tx.abort(); throw e; }
  tx.objectStore('quests').put(next);
  enqueueOp(tx, 'quest.upsert', questToPayload(next, q.revision || 0));
  await txDone(tx);
  return next;
}

// pause / resume / archive / restore. None of these touch XP, completions or Gold.
export async function changeQuestStatus(db, id, action) {
  const from = { pause: ['active'], resume: ['paused'], archive: ['active', 'paused', 'completed'], restore: ['archived', 'abandoned'] }[action];
  if (!from) throw new Error('Unknown quest action.');
  const tx = db.transaction(['quests', 'completions', 'syncQueue'], 'readwrite');
  const q = await wrap(tx.objectStore('quests').get(id));
  if (!q) abortWith(tx, 'Quest not found.');
  if (!from.includes(q.status)) abortWith(tx, `Cannot ${action} a ${q.status} quest.`);
  let status = { pause: 'paused', resume: 'active', archive: 'archived', restore: 'active' }[action];
  if (action === 'restore' && !RECURRING.has(q.type) && await wrap(tx.objectStore('completions').index('byQuestPeriod').get([id, 'once']))) {
    status = 'completed'; // a one-time quest that was already finished must not become completable again
  }
  const moved = { ...q, status, updatedAt: new Date().toISOString() };
  if ((action === 'resume' || action === 'restore') && q.deadlineAt && Date.parse(q.deadlineAt) <= Date.now()) moved.deadlineExcused = 'inactive';   // it fell due while the quest was set aside: never punished
  if (q.status === 'abandoned') Object.assign(moved, { deadlineAt: null, deadlineConsent: false, deadlineSetAt: null, deadlineExcused: null, abandonedAt: null });
  tx.objectStore('quests').put(moved);
  enqueueOp(tx, 'quest.upsert', questToPayload(moved, q.revision || 0));
  await txDone(tx);
  return status;
}

// Permanent delete: removes ONLY the quest definition. Completions, XP and ledger rows stay (they keep questId + title snapshot).
export async function deleteQuest(db, id) {
  const tx = db.transaction(['quests', 'syncQueue'], 'readwrite');
  const q = await wrap(tx.objectStore('quests').get(id));
  if (!q) abortWith(tx, 'Quest not found.');
  tx.objectStore('quests').delete(id);
  enqueueOp(tx, 'quest.delete', questToPayload(q, q.revision || 0));   // a tombstone for other devices; history is never deleted
  await txDone(tx);
}

// Name and picture. undefined = leave as is; avatar null = remove the picture. Both sync like any other setting.
export async function setProfileDetails(db, { displayName, avatar } = {}) {
  const name = displayName === undefined ? undefined : validateName(displayName);
  const pic = avatar === undefined ? undefined : validateAvatar(avatar);
  const tx = db.transaction(['profile', 'syncQueue'], 'readwrite');
  const p = await wrap(tx.objectStore('profile').get('player_1'));
  const fields = {};
  if (name !== undefined && name !== p.displayName) { p.displayName = name; fields.display_name = name; }
  if (pic !== undefined && pic !== (p.avatar ?? null)) { p.avatar = pic; fields.avatar = pic; }
  if (Object.keys(fields).length) {
    p.updatedAt = new Date().toISOString();
    tx.objectStore('profile').put(p);
    enqueueOp(tx, 'settings.update', settingsToPayload(fields, p.revision ?? 1));
  }
  await txDone(tx);
  return p;
}

export async function setWeeklyTarget(db, days) {
  if (!Number.isInteger(days) || days < 1 || days > 7) throw new Error('Weekly target must be a whole number from 1 to 7.');
  const tx = db.transaction(['profile', 'syncQueue'], 'readwrite');
  const p = await wrap(tx.objectStore('profile').get('player_1'));
  p.weeklyTargetDays = days; p.updatedAt = new Date().toISOString();
  tx.objectStore('profile').put(p);
  enqueueOp(tx, 'settings.update', settingsToPayload({ weekly_target_days: days }, p.revision ?? 1));
  await txDone(tx);
}

// ONE atomic transaction: completion row + player XP + attribute XP + Gold ledger credit (+ close one-time quests).
// Duplicates are blocked by database indexes, not buttons: the unique [questId, periodKey] completion index and the
// unique ledger transactionKey. Any failure aborts everything, so there is never a completion without its Gold
// (or Gold without its completion).
export function completeQuest(db, questId, now = new Date()) {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(['quests', 'completions', 'profile', 'attributes', 'currencyLedger', 'syncQueue'], 'readwrite');
    let outcome, failure;
    tx.oncomplete = () => resolve(outcome);
    tx.onabort = () => reject(failure || tx.error || new Error('Transaction aborted'));
    const fail = (err) => { failure = err; try { tx.abort(); } catch { /* already finished */ } };
    const failOn = (req) => { req.onerror = (ev) => { ev.preventDefault(); fail(ev.target.error && ev.target.error.name === 'ConstraintError' ? new DuplicateCompletionError() : ev.target.error); }; };

    tx.objectStore('quests').get(questId).onsuccess = (e) => {
      const quest = e.target.result;
      if (!quest) return fail(new Error('Quest not found.'));
      if (quest.status !== 'active') return fail(new Error('Quest is not active.'));
      tx.objectStore('profile').get('player_1').onsuccess = (pe) => {
        const profile = pe.target.result;
        const gold = goldAwardFor(quest, profile.difficultyMode);
        const at = now.toISOString(), periodKey = periodKeyFor(quest.type, now);
        const completion = {
          id: newId(), questId, periodKey, questTitleSnapshot: quest.title, attributeId: quest.attributeId,
          effortTier: quest.effortTier, xpAwarded: quest.xpReward, goldAwarded: gold, completedAt: at,
        };
        const add = tx.objectStore('completions').add(completion);
        failOn(add);
        add.onsuccess = () => {
          enqueueOp(tx, 'completion.add', completionToPayload(completion));
          profile.totalXp += completion.xpAwarded; profile.updatedAt = at;
          tx.objectStore('profile').put(profile);
          tx.objectStore('attributes').get(quest.attributeId).onsuccess = (ae) => {
            const a = ae.target.result;
            a.totalXp += completion.xpAwarded;
            tx.objectStore('attributes').put(a);
          };
          if (gold > 0) {
            const credit = {
              id: newId(), amount: gold, reason: `Quest completed: ${quest.title}`, relatedCompletionId: completion.id,
              relatedRedemptionId: null, createdAt: at, transactionKey: `completion:${questId}:${periodKey}`,
            };
            failOn(tx.objectStore('currencyLedger').add(credit));
            enqueueOp(tx, 'ledger.add', ledgerToPayload(credit));
          }
          if (!RECURRING.has(quest.type)) {
            const closed = { ...quest, status: 'completed', updatedAt: at };
            tx.objectStore('quests').put(closed);
            enqueueOp(tx, 'quest.upsert', questToPayload(closed, quest.revision || 0));
          }
          outcome = completion;
        };
      };
    };
  });
}

// ---- Rewards, redemption and refunds -------------------------------------------
// Every money movement runs in ONE transaction and re-checks the rules inside it (the UI balance is never trusted).
// Overlapping read-write transactions are serialized by IndexedDB, so two simultaneous redemptions cannot both spend the same Gold.
async function inTx(db, stores, fn) {
  const tx = db.transaction(stores, 'readwrite');
  const done = txDone(tx);
  done.catch(() => {}); // surfaced through `await done` below; avoids an unhandled rejection if we abort early
  try {
    const result = await fn(tx);
    await done;
    return result;
  } catch (e) {
    try { tx.abort(); } catch { /* already finished */ }
    throw e;
  }
}

export async function createReward(db, input) {
  const clean = validateReward(input);
  const now = new Date().toISOString();
  const reward = { id: newId(), ...clean, isActive: true, createdAt: now, updatedAt: now, revision: 0 };
  await inTx(db, ['rewards', 'syncQueue'], (tx) => { tx.objectStore('rewards').add(reward); enqueueOp(tx, 'reward.upsert', rewardToPayload(reward, 0)); });
  return reward;
}

// Editing changes the shop listing only. Past redemptions keep their own title and amount snapshots.
export function updateReward(db, id, fields) {
  return inTx(db, ['rewards', 'syncQueue'], async (tx) => {
    const r = await wrap(tx.objectStore('rewards').get(id));
    if (!r) throw new Error('Reward not found.');
    const clean = validateReward({ title: fields.title ?? r.title, description: fields.description ?? r.description, goldCost: fields.goldCost ?? r.goldCost });
    const next = { ...r, ...clean, updatedAt: new Date().toISOString() };
    tx.objectStore('rewards').put(next);
    enqueueOp(tx, 'reward.upsert', rewardToPayload(next, r.revision || 0));
    return next;
  });
}

// Archive = isActive false; restore = isActive true. Rewards are never deleted (redemptions reference them).
export function setRewardActive(db, id, isActive) {
  return inTx(db, ['rewards', 'syncQueue'], async (tx) => {
    const r = await wrap(tx.objectStore('rewards').get(id));
    if (!r) throw new Error('Reward not found.');
    const flipped = { ...r, isActive: !!isActive, updatedAt: new Date().toISOString() };
    tx.objectStore('rewards').put(flipped);
    enqueueOp(tx, 'reward.upsert', rewardToPayload(flipped, r.revision || 0));
  });
}

const mapConstraint = (e, Err) => (e && e.name === 'ConstraintError' ? new Err() : e);

// requestId makes a retry/double-tap idempotent: the same id can only ever be processed once.
export async function redeemReward(db, rewardId, { now = new Date(), requestId } = {}) {
  try {
    return await inTx(db, ['rewards', 'redemptions', 'currencyLedger', 'syncQueue'], async (tx) => {
      const reward = await wrap(tx.objectStore('rewards').get(rewardId));
      if (!reward) throw new Error('Reward not found.');
      if (!reward.isActive) throw new Error('This reward is archived. Restore it to redeem.');
      const balance = goldBalance(await wrap(tx.objectStore('currencyLedger').getAll()));
      if (balance < reward.goldCost) throw new InsufficientGoldError(balance, reward.goldCost);
      const at = now.toISOString();
      const redemption = { id: requestId || newId(), rewardId, rewardTitleSnapshot: reward.title, goldSpent: reward.goldCost, status: 'redeemed', redeemedAt: at };
      const debit = {
        id: newId(), amount: -reward.goldCost, reason: `Redeemed: ${reward.title}`, relatedCompletionId: null,
        relatedRedemptionId: redemption.id, createdAt: at, transactionKey: `redeem:${redemption.id}`,
      };
      tx.objectStore('redemptions').add(redemption);
      tx.objectStore('currencyLedger').add(debit);
      enqueueOp(tx, 'redemption.add', redemptionToPayload(redemption));
      enqueueOp(tx, 'ledger.add', ledgerToPayload(debit));
      return redemption;
    });
  } catch (e) { throw mapConstraint(e, DuplicateRedemptionError); }
}

// Refund = a NEW positive ledger entry + status change. The original debit is never edited or deleted.
export async function refundRedemption(db, redemptionId, now = new Date()) {
  try {
    return await inTx(db, ['redemptions', 'currencyLedger', 'syncQueue'], async (tx) => {
      const r = await wrap(tx.objectStore('redemptions').get(redemptionId));
      if (!r) throw new Error('Redemption not found.');
      if (r.status !== 'redeemed') throw new AlreadyRefundedError();
      const at = now.toISOString();
      const credit = {
        id: newId(), amount: r.goldSpent, reason: `Refund: ${r.rewardTitleSnapshot}`, relatedCompletionId: null,
        relatedRedemptionId: r.id, createdAt: at, transactionKey: `refund:${r.id}`,
      };
      tx.objectStore('currencyLedger').add(credit);
      const next = { ...r, status: 'refunded', refundedAt: at };
      tx.objectStore('redemptions').put(next);
      enqueueOp(tx, 'redemption.refund', { id: r.id, refunded_at: at });
      enqueueOp(tx, 'ledger.add', ledgerToPayload(credit));
      return next;
    });
  } catch (e) { throw mapConstraint(e, AlreadyRefundedError); }
}

// ---- Discipline ------------------------------------------------------------------------------------------
// Everything here is local-first and idempotent: events have fixed ids derived from what happened, so evaluating twice
// (or on two devices, once sync arrives) can never punish the same thing twice. Gold only moves through the ledger.
async function trustedNowMs(tx, now) {   // never earlier than the latest time this device has already seen
  const rec = await wrap(tx.objectStore('syncMeta').get('timeHighWater'));
  const t = Math.max(now.getTime(), rec ? rec.value : 0);
  tx.objectStore('syncMeta').put({ key: 'timeHighWater', value: t });
  return t;
}
const getAll = (tx, name) => wrap(tx.objectStore(name).getAll());

export async function setDiscipline(db, { enabled, intensity, triggers, now = new Date() } = {}) {
  if (intensity !== undefined && !INTENSITIES[intensity]) throw new Error('Unknown intensity.');
  const tx = db.transaction('profile', 'readwrite');
  const p = await wrap(tx.objectStore('profile').get('player_1'));
  const at = now.toISOString();
  if (enabled !== undefined) { if (enabled && !p.disciplineEnabled) p.disciplineEnabledAt = at; p.disciplineEnabled = !!enabled; }   // turning it on is never retroactive
  if (intensity !== undefined) p.disciplineIntensity = intensity;
  if (triggers) p.disciplineTriggers = { ...DEFAULT_TRIGGERS, ...p.disciplineTriggers, ...Object.fromEntries(Object.entries(triggers).filter(([k, v]) => k in DEFAULT_TRIGGERS && typeof v === 'boolean')) };
  p.updatedAt = at;
  tx.objectStore('profile').put(p);
  await txDone(tx);
  return p;
}

// Deliberately giving up a quest. Pausing, archiving, editing and deleting are separate and never punished.
export async function abandonQuest(db, id, { now = new Date() } = {}) {
  const tx = db.transaction(['quests', 'profile', 'disciplineEvents', 'penalties', 'syncQueue', 'syncMeta'], 'readwrite');
  const q = await wrap(tx.objectStore('quests').get(id));
  if (!q) abortWith(tx, 'Quest not found.');
  if (q.status !== 'active' && q.status !== 'paused') abortWith(tx, 'Only active or paused quests can be abandoned.');
  const nowMs = await trustedNowMs(tx, now), at = new Date(nowMs).toISOString();
  const profile = await wrap(tx.objectStore('profile').get('player_1')), settings = settingsOf(profile);
  const live = q.deadlineAt && q.deadlineConsent && !q.deadlineExcused && Date.parse(q.deadlineAt) > nowMs;   // only a live commitment can be broken
  let event = null, penalty = null;
  if (live && settings.enabled && settings.triggers.abandon) {
    const events = await getAll(tx, 'disciplineEvents');
    event = buildEvent({ kind: 'abandoned', quest: q, occurredAt: at, settings, mode: profile.difficultyMode, nowMs });
    tx.objectStore('disciplineEvents').add(event);
    if (event.outcome === 'penalty') {
      penalty = buildPenalty(event, planFor({ intensity: settings.intensity, mode: event.mode, effortTier: q.effortTier, repeats: countRepeats(events, at) }), nowMs);
      tx.objectStore('penalties').add(penalty);
    }
  }
  const gone = { ...q, status: 'abandoned', abandonedAt: at, updatedAt: at };
  tx.objectStore('quests').put(gone);
  enqueueOp(tx, 'quest.upsert', questToPayload(gone, q.revision || 0));
  await txDone(tx);
  return { event, penalty };
}

// Looks for newly missed deadlines and applies status changes that follow from the data (expiry, recovery). Safe to call often.
export async function evaluateDiscipline(db, { now = new Date() } = {}) {
  const tx = db.transaction(['profile', 'quests', 'completions', 'modeEvents', 'disciplineEvents', 'penalties', 'syncMeta'], 'readwrite');
  const nowMs = await trustedNowMs(tx, now);
  const [profile] = await getAll(tx, 'profile'), quests = await getAll(tx, 'quests'), completions = await getAll(tx, 'completions');
  const modeEvents = await getAll(tx, 'modeEvents'), events = await getAll(tx, 'disciplineEvents'), penalties = await getAll(tx, 'penalties');
  const settings = settingsOf(profile);
  const fresh = detectDeadlineEvents({ quests, completions, settings, modeEvents, eventIds: new Set(events.map((e) => e.id)), nowMs });
  const created = [], excused = [], known = [...events];
  for (const ev of fresh.sort((a, b) => Date.parse(a.occurredAt) - Date.parse(b.occurredAt))) {
    tx.objectStore('disciplineEvents').add(ev);
    known.push(ev);
    if (ev.outcome === 'penalty') {
      const pen = buildPenalty(ev, planFor({ intensity: ev.intensity, mode: ev.mode, effortTier: ev.effortTier, repeats: countRepeats(known, ev.occurredAt) }), nowMs);
      tx.objectStore('penalties').add(pen); penalties.push(pen); created.push(pen);
    } else excused.push(ev);
  }
  const settled = settlePenalties({ penalties, events: known, completions, nowMs });
  for (const t of settled) tx.objectStore('penalties').put({ ...penalties.find((p) => p.id === t.id), ...t.patch });
  await txDone(tx);
  return { created, excused, settled };
}

// The player has read the notice: now (and only now) the consequence is applied.
export async function acknowledgePenalty(db, id, { now = new Date() } = {}) {
  const tx = db.transaction(['profile', 'penalties', 'disciplineEvents', 'currencyLedger', 'completions', 'syncQueue', 'syncMeta'], 'readwrite');
  const pen = await wrap(tx.objectStore('penalties').get(id));
  if (!pen) abortWith(tx, 'Penalty not found.');
  if (pen.status !== 'pending') abortWith(tx, 'This penalty was already handled.');
  const profile = await wrap(tx.objectStore('profile').get('player_1'));
  if (profile.difficultyMode === 'rest') { tx.abort(); throw new RestModeError(); }
  const nowMs = await trustedNowMs(tx, now), at = new Date(nowMs).toISOString();
  const events = await getAll(tx, 'disciplineEvents'), completions = await getAll(tx, 'completions'), others = (await getAll(tx, 'penalties')).filter((p) => p.id !== id);
  const ev = events.find((e) => e.id === pen.eventId);
  const plan = planFor({ intensity: ev.intensity, mode: ev.mode, effortTier: ev.effortTier, repeats: countRepeats(events, ev.occurredAt) });   // judged by the mode and intensity at the time
  let applied = 0, fallback = 0, ledgerId = null;
  if (plan.gold > 0) {
    if (goldBalance(await getAll(tx, 'currencyLedger')) >= plan.gold) {   // never below zero, never debt: otherwise a recovery task instead
      applied = plan.gold; ledgerId = newId();
      const debit = { id: ledgerId, amount: -applied, reason: `Discipline: ${ev.questTitleSnapshot}`, relatedCompletionId: null, relatedRedemptionId: null, relatedPenaltyId: id, createdAt: at, transactionKey: `discipline:${id}` };
      tx.objectStore('currencyLedger').add(debit);
      enqueueOp(tx, 'ledger.add', ledgerToPayload(debit));
    } else fallback = plan.fallbackPoints;
  }
  const iso = (n) => new Date(n).toISOString();
  let next = { ...pen, status: 'active', plan, acknowledgedAt: at, activeFrom: at, expiresAt: iso(nowMs + plan.days * DAY),
    components: { gold: { planned: plan.gold, applied, fallbackPoints: fallback, ledgerId }, recoveryPoints: plan.points + fallback,
      cooldownUntil: plan.cooldownHours ? iso(nowMs + plan.cooldownHours * HOUR) : null, cosmeticOffUntil: plan.cosmeticOffHours ? iso(nowMs + plan.cosmeticOffHours * HOUR) : null } };
  const settled = settlePenalties({ penalties: [next, ...others], events, completions, nowMs }).find((t) => t.id === id);
  if (settled) next = { ...next, ...settled.patch };   // e.g. the quest was already finished late
  tx.objectStore('penalties').put(next);
  await txDone(tx);
  return next;
}

// Pay Gold to clear the remaining recovery (10 per point, at most 30). Goes through the ledger like every other Gold movement.
export async function clearPenaltyWithGold(db, id, { now = new Date() } = {}) {
  const tx = db.transaction(['penalties', 'completions', 'currencyLedger', 'syncQueue', 'syncMeta'], 'readwrite');
  const pen = await wrap(tx.objectStore('penalties').get(id));
  if (!pen || pen.status !== 'active') abortWith(tx, 'Only an active penalty can be cleared.');
  const nowMs = await trustedNowMs(tx, now), at = new Date(nowMs).toISOString();
  const alloc = allocateRecovery(await getAll(tx, 'penalties'), await getAll(tx, 'completions')).get(id);
  const { remaining, cost } = clearCost(pen, alloc ? alloc.earned : 0);
  if (remaining === 0 || cost === 0) abortWith(tx, 'Nothing is left to clear: your recovery is already complete.');
  const balance = goldBalance(await getAll(tx, 'currencyLedger'));
  if (balance < cost) { tx.abort(); throw new InsufficientGoldError(balance, cost); }
  const debit = { id: newId(), amount: -cost, reason: `Cleared a penalty with Gold`, relatedCompletionId: null, relatedRedemptionId: null, relatedPenaltyId: id, createdAt: at, transactionKey: `discipline-clear:${id}` };
  tx.objectStore('currencyLedger').add(debit);
  enqueueOp(tx, 'ledger.add', ledgerToPayload(debit));
  const next = { ...pen, status: 'cleared', clearedAt: at, clearedBy: 'gold', goldPaid: cost };
  tx.objectStore('penalties').put(next);
  await txDone(tx);
  return next;
}

// Forgiveness: dismiss an active penalty now and then. History and Gold are untouched (no refunds, nothing rewritten).
export async function forgivePenalty(db, id, { now = new Date() } = {}) {
  const tx = db.transaction(['penalties', 'profile', 'syncMeta'], 'readwrite');
  const pen = await wrap(tx.objectStore('penalties').get(id));
  if (!pen || pen.status !== 'active') abortWith(tx, 'Only an active penalty can be forgiven.');
  const nowMs = await trustedNowMs(tx, now);
  const settings = settingsOf(await wrap(tx.objectStore('profile').get('player_1')));
  const f = forgivenessAvailable(await getAll(tx, 'penalties'), settings.intensity, nowMs);
  if (!f.available) { tx.abort(); throw new ForgivenessUnavailableError(f.nextAt); }
  const next = { ...pen, status: 'cleared', clearedAt: new Date(nowMs).toISOString(), clearedBy: 'forgiveness' };
  tx.objectStore('penalties').put(next);
  await txDone(tx);
  return next;
}

// Reminder bookkeeping is local to this device (it is not a gameplay change), so it does not touch the sync queue.
export async function markReminder(db, questId, patch) {
  const tx = db.transaction('quests', 'readwrite');
  const q = await wrap(tx.objectStore('quests').get(questId));
  if (q && q.reminder) tx.objectStore('quests').put({ ...q, reminder: { ...q.reminder, ...patch } });
  await txDone(tx);
}

// ---- Cosmetics -------------------------------------------------------------------------------------------
// Buying debits Gold and grants ownership in ONE transaction. Ownership is keyed by item id and the Gold debit by a
// unique transaction key, so a double tap or retry can never charge twice or grant twice. Items are visual only.
export async function purchaseCosmetic(db, itemId, { now = new Date() } = {}) {
  const item = itemById(itemId);
  if (!item) throw new Error('Unknown item.');
  try {
    return await inTx(db, ['cosmeticOwnership', 'currencyLedger', 'syncQueue'], async (tx) => {
      if (await wrap(tx.objectStore('cosmeticOwnership').get(itemId))) throw new AlreadyOwnedError();
      const balance = goldBalance(await wrap(tx.objectStore('currencyLedger').getAll()));
      if (balance < item.price) throw new InsufficientGoldError(balance, item.price);
      const at = now.toISOString();
      const debit = { id: newId(), amount: -item.price, reason: `Purchased: ${item.name}`, relatedCompletionId: null, relatedRedemptionId: null, relatedCosmeticId: itemId, createdAt: at, transactionKey: `cosmetic:${itemId}` };
      const own = { itemId, source: 'gold', pricePaid: item.price, acquiredAt: at };
      tx.objectStore('currencyLedger').add(debit);
      tx.objectStore('cosmeticOwnership').add(own);
      enqueueOp(tx, 'cosmetic.purchase', cosmeticPurchasePayload(own, debit, item));
      return own;
    });
  } catch (e) { throw mapConstraint(e, AlreadyOwnedError); }
}

// Equip an owned item into its slot (itemId = null returns the slot to the default look).
export function equipCosmetic(db, slot, itemId) {
  return inTx(db, ['cosmeticOwnership', 'equippedCosmetics', 'syncQueue'], async (tx) => {
    if (!SLOTS[slot]) throw new Error('Unknown slot.');
    if (itemId) {
      const item = itemById(itemId);
      if (!item || item.slot !== slot) throw new Error('That item does not go in this slot.');
      if (!(await wrap(tx.objectStore('cosmeticOwnership').get(itemId)))) throw new NotOwnedError();
    }
    const cur = await wrap(tx.objectStore('equippedCosmetics').get(slot));
    if ((cur ? cur.itemId : null) === (itemId || null)) return cur || null;     // already so: nothing to change
    const next = { slot, itemId: itemId || null, revision: cur ? cur.revision : 0, updatedAt: new Date().toISOString() };
    tx.objectStore('equippedCosmetics').put(next);
    enqueueOp(tx, 'cosmetic.equip', { slot, item_id: next.itemId, base_revision: next.revision });
    return next;
  });
}

export async function setDifficultyMode(db, mode) {
  if (!MODES.includes(mode)) throw new Error('Unknown mode.');
  const tx = db.transaction(['profile', 'syncQueue', 'modeEvents'], 'readwrite');
  const p = await wrap(tx.objectStore('profile').get('player_1'));
  const changed = p.difficultyMode !== mode;
  const lastAt = Math.max(0, ...(await wrap(tx.objectStore('modeEvents').getAll())).map((e) => Date.parse(e.at)));
  p.difficultyMode = mode; p.updatedAt = new Date(Math.max(Date.now(), lastAt + 1)).toISOString();   // strictly after the previous change, so the log always has one clear order
  tx.objectStore('profile').put(p);
  if (changed) tx.objectStore('modeEvents').add({ id: newId(), mode, at: p.updatedAt });   // an immutable log: punishments are judged by the mode at the time, never the current one
  enqueueOp(tx, 'settings.update', settingsToPayload({ difficulty_mode: mode }, p.revision ?? 1));
  await txDone(tx);
}

export async function exportData(db) {
  const s = await getState(db);
  return {
    app: 'life-rpg', schemaVersion: BACKUP_SCHEMA_VERSION, exportFormatVersion: EXPORT_FORMAT_VERSION, exportedAt: new Date().toISOString(),
    data: { profile: [s.profile], attributes: s.attributes, quests: s.quests, completions: s.completions,
      currencyLedger: s.currencyLedger, rewards: s.rewards, redemptions: s.redemptions,
      cosmeticOwnership: s.cosmeticOwnership, equippedCosmetics: s.equippedCosmetics,
      modeEvents: s.modeEvents, disciplineEvents: s.disciplineEvents, penalties: s.penalties },
  };
}

const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

// v1/v2/v3 backup -> v3-shaped data with safe defaults. Never invents Gold or ledger rows.
export function upgradeBackup(b) {
  const d = b.data, fill = (list, defaults) => list.map((r) => (isObj(r) ? { ...defaults(r), ...r } : r));
  return {
    profile: fill(d.profile, () => ({ weeklyTargetDays: 4, revision: 1, avatar: null, disciplineEnabled: false, disciplineIntensity: 'standard', disciplineTriggers: { ...DEFAULT_TRIGGERS }, disciplineEnabledAt: null })),
    attributes: d.attributes,
    quests: fill(d.quests, (q) => ({ isGoldEligible: true, updatedAt: q.createdAt, revision: 0 })),
    completions: d.completions,
    currencyLedger: d.currencyLedger ?? [], rewards: fill(d.rewards ?? [], () => ({ revision: 0 })), redemptions: d.redemptions ?? [],
    cosmeticOwnership: d.cosmeticOwnership ?? [], equippedCosmetics: d.equippedCosmetics ?? [],
    modeEvents: d.modeEvents ?? (isObj(d.profile[0]) ? [{ id: 'mode-initial', mode: d.profile[0].difficultyMode, at: d.profile[0].createdAt }] : []),
    disciplineEvents: d.disciplineEvents ?? [], penalties: d.penalties ?? [],
  };
}

// Accepts schemaVersion 1, 2 or 3. Returns upgraded v3 data; throws BackupValidationError; never touches the database.
export function validateBackup(b) {
  const bad = (m) => { throw new BackupValidationError(m); };
  const str = (v) => typeof v === 'string' && v.length > 0;
  const num = (v) => Number.isFinite(v) && v >= 0;
  const int = (v) => Number.isInteger(v);
  const date = (v) => typeof v === 'string' && !Number.isNaN(Date.parse(v));
  if (!isObj(b) || b.app !== 'life-rpg') bad('This file is not a Life RPG backup.');
  if (![1, 2, 3, 4, 5].includes(b.schemaVersion)) bad(`Unsupported schemaVersion: ${b.schemaVersion}.`);
  if (b.exportFormatVersion !== EXPORT_FORMAT_VERSION) bad(`Unsupported exportFormatVersion: ${b.exportFormatVersion}.`);
  if (!isObj(b.data)) bad('Backup has no data section.');
  const required = b.schemaVersion >= 5 ? STORES : b.schemaVersion === 4 ? STORES.slice(0, 9) : b.schemaVersion === 3 ? STORES.slice(0, 7) : STORES.slice(0, 4);
  for (const s of required) if (!Array.isArray(b.data[s])) bad(`Backup is missing the "${s}" list.`);
  for (const s of STORES) if (b.data[s] !== undefined && !Array.isArray(b.data[s])) bad(`"${s}" must be a list.`);
  const d = upgradeBackup(b);

  if (d.profile.length !== 1) bad('Backup must contain exactly one profile.');
  const p = d.profile[0];
  if (!isObj(p) || p.id !== 'player_1' || !str(p.displayName) || !num(p.totalXp) || !MODES.includes(p.difficultyMode)
    || !Number.isInteger(p.weeklyTargetDays) || p.weeklyTargetDays < 1 || p.weeklyTargetDays > 7) bad('Profile data is invalid.');

  const attrIds = new Set();
  for (const a of d.attributes) {
    if (!isObj(a) || !str(a.id) || !str(a.name) || !num(a.totalXp) || attrIds.has(a.id)) bad('Attribute data is invalid.');
    attrIds.add(a.id);
  }
  for (const a of DEFAULT_ATTRIBUTES) if (!attrIds.has(a.id)) bad(`Attribute "${a.name}" is missing.`);

  const questIds = new Set();
  for (const q of d.quests) {
    if (!isObj(q) || !str(q.id) || questIds.has(q.id) || !str(q.title) || !QUEST_TYPES[q.type] || !EFFORT_TIERS[q.effortTier]
      || q.xpReward !== EFFORT_TIERS[q.effortTier].xp || !attrIds.has(q.attributeId)
      || !['active', 'paused', 'completed', 'archived', 'abandoned'].includes(q.status) || !str(q.createdAt)
      || (q.deadlineAt != null && !date(q.deadlineAt)) || (q.reminder != null && !isObj(q.reminder))
      || typeof q.isGoldEligible !== 'boolean' || !str(q.updatedAt)) bad('Quest data is invalid.');
    questIds.add(q.id);
  }

  // Completions may outlive their quest (permanent deletion keeps history), so questId need not exist in quests.
  const keys = new Set(), compIds = new Set();
  for (const c of d.completions) {
    if (!isObj(c) || !str(c.id) || compIds.has(c.id) || !str(c.questId) || !str(c.periodKey) || !str(c.questTitleSnapshot)
      || !attrIds.has(c.attributeId) || !num(c.xpAwarded) || !date(c.completedAt)
      || (c.goldAwarded !== undefined && !num(c.goldAwarded))) bad('Completion history is invalid.');
    if (c.effortTier !== undefined && !EFFORT_TIERS[c.effortTier]) bad('Completion history is invalid.');
    const k = `${c.questId}|${c.periodKey}`;
    if (keys.has(k)) bad('Completion history contains a duplicate.');
    compIds.add(c.id); keys.add(k);
  }

  const rewardIds = new Set();
  for (const r of d.rewards) {
    if (!isObj(r) || !str(r.id) || rewardIds.has(r.id) || !str(r.title) || (r.description !== undefined && typeof r.description !== 'string')
      || !int(r.goldCost) || r.goldCost < 1 || r.goldCost > 100000 || typeof r.isActive !== 'boolean' || !date(r.createdAt) || !date(r.updatedAt)) bad('Reward data is invalid.');
    rewardIds.add(r.id);
  }
  const redIds = new Set();
  for (const r of d.redemptions) {
    if (!isObj(r) || !str(r.id) || redIds.has(r.id) || !rewardIds.has(r.rewardId) || !str(r.rewardTitleSnapshot)
      || !int(r.goldSpent) || r.goldSpent < 1 || !['redeemed', 'refunded'].includes(r.status) || !date(r.redeemedAt)
      || (r.refundedAt !== undefined && !date(r.refundedAt))) bad('Redemption data is invalid.');
    redIds.add(r.id);
  }

  const txKeys = new Set(), ledgerIds = new Set();
  for (const l of d.currencyLedger) {
    if (!isObj(l) || !str(l.id) || ledgerIds.has(l.id) || !int(l.amount) || l.amount === 0 || !str(l.reason) || !date(l.createdAt)
      || !str(l.transactionKey) || txKeys.has(l.transactionKey)) bad('Gold ledger data is invalid.');
    if (l.relatedCompletionId != null && !compIds.has(l.relatedCompletionId)) bad('A ledger entry points to a missing completion.');
    if (l.relatedRedemptionId != null && !redIds.has(l.relatedRedemptionId)) bad('A ledger entry points to a missing redemption.');
    ledgerIds.add(l.id); txKeys.add(l.transactionKey);
  }
  let balance = 0; // replay in time order (credits first on ties): the balance may never dip below zero
  for (const l of [...d.currencyLedger].sort((x, y) => Date.parse(x.createdAt) - Date.parse(y.createdAt) || y.amount - x.amount)) {
    balance += l.amount;
    if (balance < 0) bad('Gold ledger would produce a negative balance.');
  }
  for (const c of d.completions) { // no completion may claim Gold that the ledger does not hold
    if (c.goldAwarded > 0 && !d.currencyLedger.some((l) => l.relatedCompletionId === c.id && l.amount === c.goldAwarded)) bad('A completion is missing its Gold credit.');
  }
  if (typeof p.disciplineEnabled !== 'boolean' || !INTENSITIES[p.disciplineIntensity]) bad('Discipline settings are invalid.');
  try { validateName(p.displayName); validateAvatar(p.avatar ?? null); } catch { bad('Profile name or picture is invalid.'); }
  const modeIds = new Set();
  for (const m of d.modeEvents) { if (!isObj(m) || !str(m.id) || modeIds.has(m.id) || !MODES.includes(m.mode) || !date(m.at)) bad('Mode history is invalid.'); modeIds.add(m.id); }
  const evIds = new Set();
  for (const e of d.disciplineEvents) {
    if (!isObj(e) || !str(e.id) || evIds.has(e.id) || !['deadline_missed', 'abandoned', 'challenge_failed'].includes(e.kind) || !str(e.sourceId) || !date(e.occurredAt) || !date(e.detectedAt)
      || !['penalty', 'excused_rest'].includes(e.outcome) || !INTENSITIES[e.intensity] || !MODES.includes(e.mode)) bad('Discipline history is invalid.');
    evIds.add(e.id);
  }
  const penIds = new Set();
  for (const pn of d.penalties) {
    if (!isObj(pn) || !str(pn.id) || penIds.has(pn.id) || !evIds.has(pn.eventId) || !['pending', 'active', 'cleared', 'expired'].includes(pn.status) || !date(pn.createdAt) || !isObj(pn.plan)
      || (pn.status === 'active' && !isObj(pn.components))) bad('A penalty record is invalid.');
    penIds.add(pn.id);
  }
  for (const l of d.currencyLedger) if (l.relatedPenaltyId != null && !penIds.has(l.relatedPenaltyId)) bad('A Gold entry points to a missing penalty.');
  const ownIds = new Set();
  for (const o of d.cosmeticOwnership) {
    if (!isObj(o) || !str(o.itemId) || ownIds.has(o.itemId) || !['gold', 'achievement'].includes(o.source) || !int(o.pricePaid) || o.pricePaid < 0 || !date(o.acquiredAt)) bad('Cosmetic ownership data is invalid.');
    ownIds.add(o.itemId);
  }
  const slotsSeen = new Set();
  for (const e of d.equippedCosmetics) {
    if (!isObj(e) || !str(e.slot) || slotsSeen.has(e.slot) || (e.itemId !== null && !str(e.itemId)) || !int(e.revision) || e.revision < 0) bad('Equipped item data is invalid.');
    if (e.itemId !== null && !ownIds.has(e.itemId)) bad('An equipped item is not owned.');
    slotsSeen.add(e.slot);
  }
  for (const o of d.cosmeticOwnership) {   // a purchased item needs its Gold debit; a Gold debit for an item needs the item
    if (o.source === 'gold' && o.pricePaid > 0 && !d.currencyLedger.some((l) => l.relatedCosmeticId === o.itemId && l.amount === -o.pricePaid)) bad('A purchased item has no matching Gold debit.');
  }
  for (const l of d.currencyLedger) if (l.relatedCosmeticId != null && (!str(l.relatedCosmeticId) || (l.amount < 0 && !ownIds.has(l.relatedCosmeticId)))) bad('A Gold debit points to an item that is not owned.');
  for (const r of d.redemptions) {
    const rows = d.currencyLedger.filter((l) => l.relatedRedemptionId === r.id);
    if (!rows.some((l) => l.amount === -r.goldSpent)) bad(`Redemption "${r.rewardTitleSnapshot}" has no matching Gold debit.`);
    if (r.status === 'refunded' && !rows.some((l) => l.amount === r.goldSpent)) bad(`Refunded redemption "${r.rewardTitleSnapshot}" has no matching refund credit.`);
  }
  return d;
}

// Clear + refill every store inside ONE transaction. Any failure aborts and rolls everything back.
export function restoreInTransaction(db, data) {
  const tx = db.transaction([...STORES, 'syncQueue', 'syncMeta'], 'readwrite');
  for (const s of STORES) {
    const store = tx.objectStore(s);
    store.clear();
    data[s].forEach((row) => store.add(row));
  }
  // The old unsent changes described the replaced data. Flag the new data so the next sync uploads it as a snapshot.
  tx.objectStore('syncQueue').clear();
  tx.objectStore('syncMeta').put({ key: 'snapshotPending', value: true });
  return txDone(tx);
}

export async function importData(db, text) {
  let parsed;
  try { parsed = JSON.parse(text); } catch { throw new BackupValidationError('File is not valid JSON.'); }
  const data = validateBackup(parsed);
  await restoreInTransaction(db, data);
}

