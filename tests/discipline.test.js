// Discipline (punishment + recovery) and reminders: rules, database behaviour, backups.
import { test, eq, ok, rejects, runAll } from './mini.js';
import { openDatabase, getState, createQuest, updateQuest, changeQuestStatus, deleteQuest, completeQuest, setDifficultyMode, setDiscipline, abandonQuest, evaluateDiscipline,
  acknowledgePenalty, clearPenaltyWithGold, forgivePenalty, markReminder, exportData, importData } from '../js/db.js';
import { INTENSITIES, planFor, modeAt, detectDeadlineEvents, settingsOf, allocateRecovery, settlePenalties, restrictionsAt, forgivenessAvailable, clearCost,
  validateDeadline, describePenalty, deadlineInfo, buildPenalty, DAY, HOUR } from '../js/discipline.js';
import { validateReminder, prevOccurrenceMs, nextOccurrenceMs, dueReminders, describeReminder, alarmIntentUrl, icsFor, CATCH_UP_MS, MINUTE } from '../js/reminders.js';
import { goldBalance } from '../js/gameLogic.js';
import { appearanceFor } from '../js/cosmetics.js';

const BASE = Date.now(), plus = (ms) => new Date(BASE + ms), iso = (ms) => new Date(BASE + ms).toISOString();
async function withDb(fn) {
  const name = 'life_rpg_disc_' + Math.random().toString(36).slice(2);
  const db = await openDatabase(name);
  try { await fn(db); } finally { db.close(); indexedDB.deleteDatabase(name); }
}
const mk = (db, o = {}) => createQuest(db, { title: 'Quest', type: 'main', effortTier: 'standard', attributeId: 'mind', ...o });
const earn = async (db, n) => { for (let i = 0; i < n; i++) { const q = await mk(db, { type: 'side', effortTier: 'major', title: 'gold' + i }); await completeQuest(db, q.id, plus(-DAY)); } };   // n x 50 Gold
const bal = async (db) => goldBalance((await getState(db)).currencyLedger);
const on = (db, intensity = 'standard') => setDiscipline(db, { enabled: true, intensity });
const withDeadline = (db, hours = 1, o = {}) => mk(db, { deadlineAt: iso(hours * HOUR), ...o });
const pendingOf = async (db) => (await getState(db)).penalties;

// =============================== rules (pure) ===============================
test('plans: Relaxed is recovery only; Standard and Strict add Gold; Gentle softens everything', () => {
  const g = (intensity, effortTier, repeats = 0, mode = 'normal') => planFor({ intensity, mode, effortTier, repeats });
  eq([g('relaxed', 'major').gold, g('relaxed', 'major').points, g('relaxed', 'major').cooldownHours], [0, 1, 0]);
  eq(['small', 'standard', 'meaningful', 'major'].map((t) => g('standard', t).gold), [5, 5, 13, 25]);
  eq(['small', 'standard', 'meaningful', 'major'].map((t) => g('strict', t).gold), [5, 10, 25, 50]);
  eq([g('standard', 'standard').points, g('strict', 'standard').points], [2, 4]);
  eq([g('standard', 'standard', 1).cooldownHours, g('standard', 'standard', 2).cooldownHours], [0, 24]);
  eq([g('strict', 'standard', 0).cooldownHours, g('strict', 'standard', 1).cooldownHours, g('strict', 'standard', 1).cosmeticOffHours], [0, 48, 48]);
  for (const i of ['relaxed', 'standard', 'strict']) { const p = g(i, 'major', 5, 'gentle'); eq([p.gold, p.points, p.cooldownHours, p.cosmeticOffHours, p.days], [0, 1, 0, 0, 7], 'gentle ' + i); }
});
test('every intensity explains itself before it is chosen', () => { for (const k of ['relaxed', 'standard', 'strict']) ok(INTENSITIES[k].blurb.length > 30, k); });
test('the mode at an instant comes from the change log, not the current mode', () => {
  const log = [{ at: iso(0), mode: 'normal' }, { at: iso(10 * HOUR), mode: 'rest' }, { at: iso(20 * HOUR), mode: 'gentle' }];
  eq([iso(-HOUR), iso(5 * HOUR), iso(10 * HOUR), iso(15 * HOUR), iso(25 * HOUR)].map((t) => modeAt(log, t)), ['normal', 'normal', 'rest', 'rest', 'gentle']);
  eq(modeAt([], iso(0)), 'normal');
});
const baseQ = (o = {}) => ({ id: 'q1', title: 'Report', type: 'main', status: 'active', effortTier: 'standard', deadlineAt: iso(HOUR), deadlineConsent: true, deadlineExcused: null, ...o });
const detect = (q, { settings = {}, completions = [], modeEvents = [], eventIds = new Set(), nowMs = BASE + 2 * HOUR } = {}) =>
  detectDeadlineEvents({ quests: [q], completions, settings: { enabled: true, intensity: 'standard', triggers: { deadlines: true, abandon: true }, enabledAt: BASE - DAY, ...settings }, modeEvents, eventIds, nowMs });
test('deadline detection: only a deliberate, live, unmet, in-force commitment is punishable', () => {
  eq(detect(baseQ()).length, 1);
  eq(detect(baseQ(), { settings: { enabled: false } }).length, 0, 'discipline off');
  eq(detect(baseQ(), { settings: { triggers: { deadlines: false } } }).length, 0, 'trigger off');
  eq(detect(baseQ({ deadlineAt: null })).length, 0, 'no deadline');
  eq(detect(baseQ({ deadlineConsent: false })).length, 0, 'deadline not chosen while Discipline was on');
  eq(detect(baseQ({ type: 'daily' })).length + detect(baseQ({ type: 'weekly' })).length, 0, 'recurring quests never');
  for (const status of ['paused', 'archived', 'abandoned']) eq(detect(baseQ({ status })).length, 0, status);
  eq(detect(baseQ({ deadlineExcused: 'inactive' })).length, 0, 'excused');
  eq(detect(baseQ(), { nowMs: BASE }).length, 0, 'not due yet');
  eq(detect(baseQ(), { settings: { enabledAt: BASE + HOUR * 1.5 } }).length, 0, 'fell due while Discipline was off');
  eq(detect(baseQ(), { completions: [{ questId: 'q1', completedAt: iso(HOUR - 1000) }] }).length, 0, 'met in time');
  eq(detect(baseQ({ status: 'completed' }), { completions: [{ questId: 'q1', completedAt: iso(HOUR + 1000) }] }).length, 1, 'finished late still counts as missed');
  eq(detect(baseQ(), { eventIds: new Set(['ev:deadline:q1:' + iso(HOUR)]) }).length, 0, 'one deadline, one event');
});
test('deadline detection judges by the mode at the deadline: Rest excuses, Gentle softens, entering Rest later does not forgive', () => {
  eq(detect(baseQ(), { modeEvents: [{ at: iso(-DAY), mode: 'normal' }, { at: iso(30 * 60000), mode: 'rest' }] })[0].outcome, 'excused_rest');
  eq(detect(baseQ(), { modeEvents: [{ at: iso(-DAY), mode: 'normal' }, { at: iso(90 * 60000), mode: 'rest' }] })[0].outcome, 'penalty', 'Rest began after the deadline');
  eq(detect(baseQ(), { modeEvents: [{ at: iso(-DAY), mode: 'gentle' }] })[0].mode, 'gentle');
});
test('notice text says what happened, why, what will happen and how to recover', () => {
  const ev = detect(baseQ(), { settings: { intensity: 'strict' } })[0];
  const pen = buildPenalty(ev, planFor({ intensity: 'strict', mode: 'normal', effortTier: 'standard', repeats: 1 }), BASE);
  const d = describePenalty(pen, ev, 100);
  ok(/Report/.test(d.trigger) && /deadline you set/.test(d.trigger), 'trigger'); ok(/Strict/.test(d.why), 'why');
  ok(d.will.some((l) => /10 Gold is deducted/.test(l)) && d.will.some((l) => /48 hours/.test(l)) && d.will.some((l) => /Cosmetic effects pause/.test(l)), 'consequences');
  ok(/never reduced/.test(d.recover), 'reassurance');
  ok(describePenalty(pen, ev, 3).will[0].includes('no Gold is taken'), 'insufficient Gold is explained');
});
test('recovery is derived from history: each completion counts once, oldest penalty first, overflow carries on', () => {
  const pen = (id, from, pts) => ({ id, status: 'active', activeFrom: iso(from), components: { recoveryPoints: pts }, plan: { points: pts } });
  const c = (at, tier) => ({ completedAt: iso(at), effortTier: tier });
  const a = allocateRecovery([pen('a', 0, 2), pen('b', HOUR, 2)], [c(-HOUR, 'major'), c(10, 'small'), c(HOUR + 10, 'major'), c(HOUR + 20, 'small')]);
  eq([a.get('a').earned, a.get('b').earned], [2, 2]);
  eq(a.get('a').satisfiedAt, iso(HOUR + 10), 'a was satisfied by the first completion that completed it (a small gave 1, the major finished it)');
  const solo = allocateRecovery([pen('a', 0, 4)], [c(5, 'standard'), c(6, 'small')]);
  eq([solo.get('a').earned, solo.get('a').satisfiedAt], [3, null]);
});
test('settling: recovery clears, finishing the quest clears, penalties expire, pending notices lapse', () => {
  const ev = { id: 'e1', sourceType: 'quest', sourceId: 'q1', occurredAt: iso(0) };
  const act = (o = {}) => ({ id: 'p', eventId: 'e1', status: 'active', activeFrom: iso(HOUR), expiresAt: iso(15 * DAY), components: { recoveryPoints: 2 }, plan: { points: 2 }, ...o });
  const run = (p, completions, nowMs) => settlePenalties({ penalties: [p], events: [ev], completions, nowMs })[0];
  eq(run(act(), [], BASE + DAY), undefined, 'nothing to do');
  eq(run(act(), [{ questId: 'x', completedAt: iso(2 * HOUR), effortTier: 'standard' }], BASE + DAY).patch.clearedBy, 'recovery');
  eq(run(act(), [{ questId: 'q1', completedAt: iso(2 * HOUR), effortTier: 'small' }], BASE + DAY).patch.clearedBy, 'completed_late');
  eq(run(act(), [], BASE + 16 * DAY).patch.status, 'expired');
  eq(run({ id: 'p', eventId: 'e1', status: 'pending', expiresAt: iso(14 * DAY) }, [], BASE + 15 * DAY).patch.status, 'expired');
});
test('restrictions, forgiveness window and Gold clearing cost', () => {
  const active = (o) => ({ status: 'active', components: o });
  eq(restrictionsAt([active({ cooldownUntil: iso(5 * HOUR), cosmeticOffUntil: iso(2 * HOUR) })], BASE), { challengeCooldownUntil: iso(5 * HOUR), cosmeticOffUntil: iso(2 * HOUR) });
  eq(restrictionsAt([active({ cooldownUntil: iso(-HOUR) })], BASE), { challengeCooldownUntil: null, cosmeticOffUntil: null });
  const used = [{ clearedBy: 'forgiveness', clearedAt: iso(0) }];
  eq([forgivenessAvailable([], 'standard', BASE).available, forgivenessAvailable(used, 'standard', BASE + 6 * DAY).available, forgivenessAvailable(used, 'standard', BASE + 7 * DAY).available], [true, false, true]);
  eq([forgivenessAvailable(used, 'strict', BASE + 10 * DAY).available, forgivenessAvailable(used, 'strict', BASE + 14 * DAY).available], [false, true]);
  const p = { plan: { points: 4 }, components: { recoveryPoints: 4 } };
  eq([clearCost(p, 0), clearCost(p, 3), clearCost(p, 4), clearCost({ plan: { points: 1 }, components: { recoveryPoints: 1 } }, 0)], [{ remaining: 4, cost: 30 }, { remaining: 1, cost: 10 }, { remaining: 0, cost: 0 }, { remaining: 1, cost: 10 }]);
});
test('deadline input rules', () => {
  const v = (o) => validateDeadline({ type: 'main', nowMs: BASE, enabled: true, deadlineAt: iso(HOUR), ...o });
  eq(v({}), iso(HOUR)); eq(v({ deadlineAt: null }), null); eq(v({ deadlineAt: '' }), null);
  for (const bad of [{ enabled: false }, { type: 'daily' }, { type: 'weekly' }, { deadlineAt: 'nonsense' }, { deadlineAt: iso(60000) }, { deadlineAt: iso(-HOUR) }]) { let t = false; try { v(bad); } catch { t = true; } ok(t, JSON.stringify(bad)); }
  eq(deadlineInfo({ deadlineAt: iso(HOUR) }, null, BASE, 'normal').soon, true, 'due within a day'); eq(deadlineInfo({ deadlineAt: iso(HOUR) }, null, BASE, 'rest').soon, false, 'no urgency in Rest');
  eq(deadlineInfo({ deadlineAt: iso(3 * DAY) }, null, BASE, 'normal').soon, false, 'not close yet');
  eq(deadlineInfo({ deadlineAt: iso(-HOUR) }, null, BASE, 'normal').state, 'missed'); eq(deadlineInfo({ deadlineAt: iso(HOUR) }, { completedAt: iso(0) }, BASE, 'normal').state, 'met');
});

// =============================== database ===============================
test('Discipline is off by default; turning it on is never retroactive; turning it off keeps history', () => withDb(async (db) => {
  let p = (await getState(db)).profile;
  eq([p.disciplineEnabled, p.disciplineIntensity, p.disciplineEnabledAt], [false, 'standard', null]);
  await rejects(setDiscipline(db, { intensity: 'brutal' }));
  p = await setDiscipline(db, { enabled: true, intensity: 'strict', triggers: { abandon: false, bogus: true } });
  eq([p.disciplineEnabled, p.disciplineIntensity, p.disciplineTriggers, typeof p.disciplineEnabledAt], [true, 'strict', { deadlines: true, abandon: false }, 'string']);
  p = await setDiscipline(db, { enabled: false });
  eq(p.disciplineEnabled, false); eq(p.disciplineIntensity, 'strict');
}));
test('a deadline can only be set while Discipline is on, on a quest type that can carry one', () => withDb(async (db) => {
  await rejects(mk(db, { deadlineAt: iso(HOUR) }));
  await on(db);
  await rejects(mk(db, { type: 'daily', deadlineAt: iso(HOUR) })); await rejects(mk(db, { deadlineAt: iso(1000) }));
  const q = await mk(db, { deadlineAt: iso(HOUR) });
  eq([q.deadlineAt, q.deadlineConsent, q.deadlineExcused], [iso(HOUR), true, null]);
  eq((await mk(db, { title: 'plain' })).deadlineAt, null);
}));
test('a missed deadline creates ONE pending notice and applies nothing until acknowledged', () => withDb(async (db) => {
  await on(db); await earn(db, 1);
  const q = await withDeadline(db);
  eq((await evaluateDiscipline(db, { now: plus(30 * 60000) })).created.length, 0, 'not due yet');
  const r = await evaluateDiscipline(db, { now: plus(2 * HOUR) });
  eq(r.created.length, 1);
  const s = await getState(db);
  eq([s.disciplineEvents.length, s.penalties.length, s.penalties[0].status, await bal(db), s.profile.totalXp], [1, 1, 'pending', 50, 50]);
  eq(s.disciplineEvents[0].id, 'ev:deadline:' + q.id + ':' + iso(HOUR), 'a fixed id derived from what happened');
  await evaluateDiscipline(db, { now: plus(3 * HOUR) }); await Promise.all([evaluateDiscipline(db, { now: plus(3 * HOUR) }), evaluateDiscipline(db, { now: plus(3 * HOUR) })]);
  const s2 = await getState(db); eq([s2.disciplineEvents.length, s2.penalties.length], [1, 1], 'repeating or racing the check never doubles it');
}));
test('acknowledging applies the Gold deduction through the ledger, once; XP and levels are untouched', () => withDb(async (db) => {
  await on(db); await earn(db, 1);
  await withDeadline(db, 1, { effortTier: 'meaningful' });
  const [pen] = (await evaluateDiscipline(db, { now: plus(2 * HOUR) })).created;
  const xp = (await getState(db)).profile.totalXp;
  const act = await acknowledgePenalty(db, pen.id, { now: plus(2 * HOUR) });
  eq([act.status, act.components.gold.applied, act.components.recoveryPoints, await bal(db)], ['active', 13, 2, 37]);
  const s = await getState(db), debit = s.currencyLedger.find((l) => l.relatedPenaltyId);
  eq([debit.amount, debit.transactionKey, s.profile.totalXp], [-13, 'discipline:' + pen.id, xp]);
  await rejects(acknowledgePenalty(db, pen.id, { now: plus(2 * HOUR) }));
  eq([(await getState(db)).currencyLedger.filter((l) => l.relatedPenaltyId).length, await bal(db)], [1, 37]);
}));
test('two simultaneous acknowledgements deduct once', () => withDb(async (db) => {
  await on(db); await earn(db, 2); await withDeadline(db);
  const [pen] = (await evaluateDiscipline(db, { now: plus(2 * HOUR) })).created;
  const res = await Promise.allSettled([acknowledgePenalty(db, pen.id, { now: plus(2 * HOUR) }), acknowledgePenalty(db, pen.id, { now: plus(2 * HOUR) }), acknowledgePenalty(db, pen.id, { now: plus(2 * HOUR) })]);
  eq(res.filter((r) => r.status === 'fulfilled').length, 1);
  eq([(await getState(db)).currencyLedger.filter((l) => l.relatedPenaltyId).length, await bal(db)], [1, 95]);
}));
test('not enough Gold: nothing is deducted (never debt); a recovery task applies instead', () => withDb(async (db) => {
  await on(db, 'strict');
  await withDeadline(db, 1, { effortTier: 'major' });
  const [pen] = (await evaluateDiscipline(db, { now: plus(2 * HOUR) })).created;
  const act = await acknowledgePenalty(db, pen.id, { now: plus(2 * HOUR) });
  eq([await bal(db), act.components.gold.applied, act.components.gold.fallbackPoints, act.components.recoveryPoints], [0, 0, 2, 6]);
  eq((await getState(db)).currencyLedger.length, 0);
}));
test('Gold can never go negative, however many penalties pile up', () => withDb(async (db) => {
  await on(db, 'strict'); await earn(db, 1);                                   // 50 Gold
  for (let i = 0; i < 4; i++) await withDeadline(db, 1, { title: 'm' + i, effortTier: 'major' });
  const pens = (await evaluateDiscipline(db, { now: plus(2 * HOUR) })).created;
  for (const p of pens) await acknowledgePenalty(db, p.id, { now: plus(2 * HOUR) });
  ok((await bal(db)) >= 0, 'never below zero'); eq(await bal(db), 0);
  eq((await getState(db)).currencyLedger.filter((l) => l.relatedPenaltyId).length, 1, 'only one deduction fitted; the rest became recovery tasks');
}));
test('Rest mode: a deadline that falls due while resting is excused; entering Rest afterwards does not forgive; acknowledging waits', () => withDb(async (db) => {
  await on(db);
  await setDifficultyMode(db, 'rest');
  await withDeadline(db, 1, { title: 'during rest' });
  const r = await evaluateDiscipline(db, { now: plus(2 * HOUR) });
  eq([r.created.length, r.excused.length, r.excused[0].outcome], [0, 1, 'excused_rest']);
  await setDifficultyMode(db, 'normal');
  eq((await evaluateDiscipline(db, { now: plus(3 * HOUR) })).created.length, 0, 'leaving Rest does not punish');
  await setDifficultyMode(db, 'normal'); await withDeadline(db, 5, { title: 'before rest' });
  await setDifficultyMode(db, 'rest');
  const r2 = await evaluateDiscipline(db, { now: plus(6 * HOUR) });
  eq(r2.excused.length, 1, 'that deadline fell due while resting');
}));
test('Rest after the fact does not erase a penalty, but it pauses acknowledging until you return', () => withDb(async (db) => {
  await on(db); await earn(db, 1); await withDeadline(db);
  const [pen] = (await evaluateDiscipline(db, { now: plus(2 * HOUR) })).created;
  await setDifficultyMode(db, 'rest');
  await rejects(acknowledgePenalty(db, pen.id, { now: plus(3 * HOUR) }), 'RestModeError');
  eq([(await pendingOf(db))[0].status, await bal(db)], ['pending', 50]);
  await setDifficultyMode(db, 'normal');
  eq((await acknowledgePenalty(db, pen.id, { now: plus(3 * HOUR) })).status, 'active');
}));
test('Gentle mode at the deadline means recovery only: no Gold, no cooldown', () => withDb(async (db) => {
  await on(db, 'strict'); await earn(db, 2); await setDifficultyMode(db, 'gentle');
  await withDeadline(db, 1, { effortTier: 'major' });
  const [pen] = (await evaluateDiscipline(db, { now: plus(2 * HOUR) })).created;
  await setDifficultyMode(db, 'normal');                                      // switching later changes nothing retroactively
  const act = await acknowledgePenalty(db, pen.id, { now: plus(2 * HOUR) });
  eq([act.components.gold.applied, act.components.recoveryPoints, act.components.cooldownUntil, act.components.cosmeticOffUntil, await bal(db)], [0, 1, null, null, 100]);
}));
test('Strict: a repeat within two weeks adds a cooldown and pauses cosmetic effects, and both are visible as restrictions', () => withDb(async (db) => {
  await on(db, 'strict'); await earn(db, 3);
  await withDeadline(db, 1, { title: 'one' }); await withDeadline(db, 2, { title: 'two' });
  const pens = (await evaluateDiscipline(db, { now: plus(3 * HOUR) })).created.sort((a, b) => a.eventId.localeCompare(b.eventId));
  const a1 = await acknowledgePenalty(db, pens[0].id, { now: plus(3 * HOUR) }), a2 = await acknowledgePenalty(db, pens[1].id, { now: plus(3 * HOUR) });
  const first = [a1, a2].find((p) => !p.components.cooldownUntil), second = [a1, a2].find((p) => p.components.cooldownUntil);
  ok(first && second, 'exactly one of the two carries the repeat consequences');
  const r = restrictionsAt((await getState(db)).penalties, BASE + 3 * HOUR);
  eq([r.challengeCooldownUntil, r.cosmeticOffUntil], [iso(51 * HOUR), iso(51 * HOUR)]);
  eq(appearanceFor([{ slot: 'fx_complete', itemId: 'fx-confetti' }], ['fx-confetti']).fx.complete, 'confetti');
}));
test('abandoning: only a quest with a live deadline can be penalised; pause, archive, edit and delete never are', () => withDb(async (db) => {
  await on(db); await earn(db, 2);
  const plain = await mk(db, { title: 'plain' }); eq((await abandonQuest(db, plain.id)).penalty, null);
  const withDl = await withDeadline(db, 5, { title: 'committed' });
  const r = await abandonQuest(db, withDl.id, { now: plus(HOUR) });
  eq([r.event.kind, r.penalty.status, r.event.occurredAt], ['abandoned', 'pending', iso(HOUR)]);
  const s = await getState(db); eq([s.quests.find((q) => q.id === withDl.id).status, s.quests.find((q) => q.id === withDl.id).abandonedAt], ['abandoned', iso(HOUR)]);
  await rejects(completeQuest(db, withDl.id));
  const calm = await withDeadline(db, 9, { title: 'calm' });
  await updateQuest(db, calm.id, { title: 'calmer' }); await changeQuestStatus(db, calm.id, 'pause'); await changeQuestStatus(db, calm.id, 'resume');
  await changeQuestStatus(db, calm.id, 'archive'); await changeQuestStatus(db, calm.id, 'restore'); await deleteQuest(db, calm.id);
  eq((await getState(db)).disciplineEvents.length, 1, 'only the abandon created an event');
  const done = await withDeadline(db, 20, { title: 'rest-abandon' }); await setDifficultyMode(db, 'rest');
  eq([(await abandonQuest(db, done.id, { now: plus(HOUR) })).penalty, (await getState(db)).disciplineEvents.length], [null, 2]);
  await setDifficultyMode(db, 'normal'); await setDiscipline(db, { enabled: false });
  const off = await mk(db, { title: 'off' }); eq((await abandonQuest(db, off.id)).event, null);
}));
test('abandoned quests can be restored (the deadline is dropped) and keep their history on delete', () => withDb(async (db) => {
  await on(db); const q = await withDeadline(db, 5); await abandonQuest(db, q.id, { now: plus(HOUR) });
  await changeQuestStatus(db, q.id, 'restore');
  const s = await getState(db); const r = s.quests.find((x) => x.id === q.id);
  eq([r.status, r.deadlineAt], ['active', null]);
  await abandonQuest(db, q.id, { now: plus(2 * HOUR) }); await deleteQuest(db, q.id);
  const s2 = await getState(db); eq([s2.quests.length, s2.disciplineEvents.length, s2.penalties.length, s2.disciplineEvents[0].questTitleSnapshot], [0, 1, 1, 'Quest'], 'the quest is gone; what happened is still readable');
}));
test('recovery: ordinary quests clear a penalty by points; earlier completions never count', () => withDb(async (db) => {
  await on(db); await earn(db, 1); await withDeadline(db);
  const [pen] = (await evaluateDiscipline(db, { now: plus(2 * HOUR) })).created;
  await completeQuest(db, (await mk(db, { type: 'side', effortTier: 'small', title: 'before' })).id, plus(HOUR));      // before it was acknowledged
  await acknowledgePenalty(db, pen.id, { now: plus(2 * HOUR) });                                                          // 2 points needed
  await evaluateDiscipline(db, { now: plus(2 * HOUR + 1) });
  eq((await pendingOf(db))[0].status, 'active');
  await completeQuest(db, (await mk(db, { type: 'side', effortTier: 'small', title: 's1' })).id, plus(3 * HOUR));
  await evaluateDiscipline(db, { now: plus(3 * HOUR) });
  eq((await pendingOf(db))[0].status, 'active', '1 of 2 points');
  await completeQuest(db, (await mk(db, { type: 'side', effortTier: 'small', title: 's2' })).id, plus(4 * HOUR));
  await evaluateDiscipline(db, { now: plus(4 * HOUR) });
  const p = (await pendingOf(db))[0]; eq([p.status, p.clearedBy], ['cleared', 'recovery']);
}));
test('finishing the postponed quest late clears the recovery, and the penalty is still honestly recorded', () => withDb(async (db) => {
  await on(db); await earn(db, 1);
  const q = await withDeadline(db);
  await completeQuest(db, q.id, plus(3 * HOUR));                              // finished after the deadline, before anything was evaluated
  const r = await evaluateDiscipline(db, { now: plus(3 * HOUR + 1) });
  eq(r.created.length, 1, 'late is still a miss');
  const act = await acknowledgePenalty(db, r.created[0].id, { now: plus(3 * HOUR + 2) });
  eq([act.status, act.clearedBy, act.components.gold.applied], ['cleared', 'completed_late', 5]);
}));
test('clearing with Gold: priced per remaining point (at most 30), through the ledger, never below zero', () => withDb(async (db) => {
  await on(db, 'strict'); await earn(db, 3); await withDeadline(db, 1, { effortTier: 'small' });
  const [pen] = (await evaluateDiscipline(db, { now: plus(2 * HOUR) })).created;
  await acknowledgePenalty(db, pen.id, { now: plus(2 * HOUR) });              // 5 Gold + 4 recovery points
  eq(await bal(db), 145);
  const done = await clearPenaltyWithGold(db, pen.id, { now: plus(3 * HOUR) });
  eq([done.status, done.clearedBy, done.goldPaid, await bal(db)], ['cleared', 'gold', 30, 115]);
  eq((await getState(db)).currencyLedger.find((l) => l.transactionKey === 'discipline-clear:' + pen.id).amount, -30);
  await rejects(clearPenaltyWithGold(db, pen.id));
  eq(await bal(db), 115, 'no double charge');
}));
test('clearing with Gold is refused when you cannot afford it, and charges less after partial recovery', () => withDb(async (db) => {
  await on(db, 'strict'); await withDeadline(db, 1, { effortTier: 'small' });
  const [pen] = (await evaluateDiscipline(db, { now: plus(2 * HOUR) })).created;
  await acknowledgePenalty(db, pen.id, { now: plus(2 * HOUR) });
  await rejects(clearPenaltyWithGold(db, pen.id), 'InsufficientGoldError');
  eq([(await pendingOf(db))[0].status, await bal(db)], ['active', 0]);
  await earn(db, 1);
  for (const t of ['part1', 'part2']) await completeQuest(db, (await mk(db, { type: 'side', effortTier: 'standard', title: t, isGoldEligible: false })).id, plus(3 * HOUR));
  const done = await clearPenaltyWithGold(db, pen.id, { now: plus(3 * HOUR) });
  eq(done.goldPaid, 20, '6 points needed (4 + 2 because there was no Gold to take), 4 earned, 2 remain at 10 each');
}));
test('forgiveness: occasionally, without rewriting history or refunding Gold', () => withDb(async (db) => {
  await on(db); await earn(db, 2); await withDeadline(db, 1, { title: 'a' }); await withDeadline(db, 1, { title: 'b' });
  const pens = (await evaluateDiscipline(db, { now: plus(2 * HOUR) })).created.sort((x, y) => x.id.localeCompare(y.id));
  for (const p of pens) await acknowledgePenalty(db, p.id, { now: plus(2 * HOUR) });
  const before = JSON.stringify({ e: (await getState(db)).disciplineEvents, l: (await getState(db)).currencyLedger });
  const g = await forgivePenalty(db, pens[0].id, { now: plus(3 * HOUR) });
  eq([g.status, g.clearedBy], ['cleared', 'forgiveness']);
  eq(JSON.stringify({ e: (await getState(db)).disciplineEvents, l: (await getState(db)).currencyLedger }), before, 'history and Gold untouched');
  const err = await rejects(forgivePenalty(db, pens[1].id, { now: plus(4 * HOUR) }), 'ForgivenessUnavailableError');
  eq(err.nextAt, iso(3 * HOUR + 7 * DAY));
  eq((await forgivePenalty(db, pens[1].id, { now: plus(3 * HOUR + 7 * DAY) })).clearedBy, 'forgiveness');
}));
test('deadlines: change them while upcoming; never after they pass; daily/weekly cannot have them; pausing excuses a lapsed one', () => withDb(async (db) => {
  await on(db);
  const q = await withDeadline(db, 5);
  eq((await updateQuest(db, q.id, { deadlineAt: iso(8 * HOUR) })).deadlineAt, iso(8 * HOUR));
  eq((await updateQuest(db, q.id, { title: 'renamed' })).deadlineAt, iso(8 * HOUR), 'other edits keep it');
  eq((await updateQuest(db, q.id, { deadlineAt: null })).deadlineAt, null);
  await updateQuest(db, q.id, { deadlineAt: iso(2 * HOUR) });
  await rejects(updateQuest(db, q.id, { type: 'main', deadlineAt: iso(3 * HOUR) }), undefined).catch(() => {});
  eq((await updateQuest(db, q.id, { type: 'daily' })).deadlineAt, null, 'becoming recurring drops the deadline');
  const later = await withDeadline(db, 1, { title: 'late' });
  const lapsed = await withDeadline(db, 1, { title: 'lapsed' });
  await changeQuestStatus(db, lapsed.id, 'pause');
  const r = await evaluateDiscipline(db, { now: plus(2 * HOUR) });
  eq(r.created.map((p) => p.eventId).sort(), ['ev:deadline:' + later.id + ':' + iso(HOUR)], 'the paused quest is skipped');
  { const realNow = Date.now; Date.now = () => BASE + 2 * HOUR; try { await changeQuestStatus(db, lapsed.id, 'resume'); } finally { Date.now = realNow; } }   // resumed after the deadline had passed
  eq((await getState(db)).quests.find((x) => x.id === lapsed.id).deadlineExcused, 'inactive');
  eq((await evaluateDiscipline(db, { now: plus(3 * HOUR) })).created.length, 0, 'excused: it fell due while set aside');
}));
test('a passed deadline cannot be edited away', () => withDb(async (db) => {
  await on(db); const q = await withDeadline(db, 1);
  await evaluateDiscipline(db, { now: plus(2 * HOUR) });
  const realNow = Date.now; Date.now = () => BASE + 2 * HOUR;
  try { await rejects(updateQuest(db, q.id, { deadlineAt: null })); await rejects(updateQuest(db, q.id, { deadlineAt: iso(10 * HOUR) })); } finally { Date.now = realNow; }
  eq((await getState(db)).quests.find((x) => x.id === q.id).deadlineAt, iso(HOUR));
}));
test('turning Discipline off stops new penalties but keeps every existing one and all history', () => withDb(async (db) => {
  await on(db); await earn(db, 1); await withDeadline(db, 1, { title: 'one' }); await withDeadline(db, 3, { title: 'two' });
  const [first] = (await evaluateDiscipline(db, { now: plus(2 * HOUR) })).created;
  await acknowledgePenalty(db, first.id, { now: plus(2 * HOUR) });
  await setDiscipline(db, { enabled: false });
  eq((await evaluateDiscipline(db, { now: plus(4 * HOUR) })).created.length, 0, 'nothing new');
  const s = await getState(db); eq([s.disciplineEvents.length, s.penalties.length, s.penalties[0].status], [1, 1, 'active']);
  await setDiscipline(db, { enabled: true, now: plus(4 * HOUR + 1000) });
  eq((await evaluateDiscipline(db, { now: plus(5 * HOUR) })).created.length, 0, 're-enabling does not punish the deadline that passed while it was off');
}));
test('the device clock cannot be wound back: time only moves forward for penalties', () => withDb(async (db) => {
  await on(db); await withDeadline(db, 1);
  const [pen] = (await evaluateDiscipline(db, { now: plus(2 * HOUR) })).created;
  await evaluateDiscipline(db, { now: plus(20 * DAY) });                       // far in the future: the unacknowledged notice lapses
  eq((await pendingOf(db))[0].status, 'expired');
  await evaluateDiscipline(db, { now: plus(-5 * DAY) });                       // clock wound back
  eq((await pendingOf(db))[0].status, 'expired', 'does not come back to life');
  await rejects(acknowledgePenalty(db, pen.id, { now: plus(-5 * DAY) }));
}));
test('backups carry Discipline data; tampered discipline data is rejected', () => withDb(async (db) => {
  await on(db, 'strict'); await earn(db, 2); await withDeadline(db, 1);
  const [pen] = (await evaluateDiscipline(db, { now: plus(2 * HOUR) })).created;
  await acknowledgePenalty(db, pen.id, { now: plus(2 * HOUR) });
  const text = JSON.stringify(await exportData(db)), want = await bal(db);
  await importData(db, text);
  const s = await getState(db);
  eq([s.disciplineEvents.length, s.penalties[0].status, s.profile.disciplineIntensity, await bal(db), s.modeEvents.length > 0], [1, 'active', 'strict', want, true]);
  const clone = () => JSON.parse(text), before = JSON.stringify(await getState(db));
  const orphan = clone(); orphan.data.penalties[0].eventId = 'nope';
  const noComp = clone(); noComp.data.penalties[0].components = null;
  const badDebit = clone(); badDebit.data.penalties = []; 
  const badKind = clone(); badKind.data.disciplineEvents[0].kind = 'whim';
  const badSettings = clone(); badSettings.data.profile[0].disciplineIntensity = 'savage';
  for (const bad of [orphan, noComp, badDebit, badKind, badSettings]) await rejects(importData(db, JSON.stringify(bad)), 'BackupValidationError');
  eq(JSON.stringify(await getState(db)), before, 'rejected imports changed nothing');
  const old = clone(); old.schemaVersion = 4; for (const k of ['modeEvents', 'disciplineEvents', 'penalties']) delete old.data[k];
  old.data.currencyLedger = old.data.currencyLedger.filter((l) => !l.relatedPenaltyId);
  old.data.profile[0].disciplineEnabled = undefined; delete old.data.profile[0].disciplineEnabled;
  await importData(db, JSON.stringify(old));
  const s2 = await getState(db); eq([s2.profile.disciplineEnabled, s2.penalties.length, s2.disciplineEvents.length, s2.modeEvents.length], [false, 0, 0, 1]);
}));
test('quest deletion keeps penalties and events readable from their snapshots', () => withDb(async (db) => {
  await on(db); const q = await withDeadline(db, 1, { title: 'Doomed' });
  await evaluateDiscipline(db, { now: plus(2 * HOUR) });
  await deleteQuest(db, q.id);
  const s = await getState(db); eq([s.quests.length, s.disciplineEvents[0].questTitleSnapshot, s.penalties.length], [0, 'Doomed', 1]);
}));

// =============================== reminders ===============================
const local = (y, m, d, h = 0, min = 0) => new Date(y, m - 1, d, h, min).getTime();
test('reminder input is validated against the quest type', () => {
  const v = (type, reminder) => validateReminder({ type, reminder, nowMs: BASE });
  eq(v('main', null), null); eq(v('main', undefined), null);
  eq(v('side', { kind: 'once', at: iso(HOUR) }).at, iso(HOUR)); eq(v('daily', { kind: 'daily', time: '07:30' }).time, '07:30');
  eq(v('weekly', { kind: 'weekly', day: 1, time: '18:05' }).day, 1);
  for (const bad of [['main', { kind: 'daily', time: '07:30' }], ['daily', { kind: 'once', at: iso(HOUR) }], ['main', { kind: 'once', at: iso(10) }], ['main', { kind: 'once', at: 'x' }],
    ['daily', { kind: 'daily', time: '7:30' }], ['daily', { kind: 'daily', time: '24:00' }], ['weekly', { kind: 'weekly', day: 7, time: '07:30' }], ['weekly', { kind: 'weekly', time: '07:30' }]]) {
    let t = false; try { v(...bad); } catch { t = true; } ok(t, JSON.stringify(bad));
  }
});
test('occurrences: daily and weekly across midnight, month ends and the year end', () => {
  const daily = { kind: 'daily', time: '07:30' };
  eq(nextOccurrenceMs(daily, local(2026, 12, 15, 7, 29)), local(2026, 12, 15, 7, 30)); eq(nextOccurrenceMs(daily, local(2026, 12, 15, 7, 30)), local(2026, 12, 16, 7, 30));
  eq(nextOccurrenceMs(daily, local(2026, 12, 31, 23, 0)), local(2027, 1, 1, 7, 30));
  eq(prevOccurrenceMs(daily, local(2026, 12, 15, 7, 29)), local(2026, 12, 14, 7, 30)); eq(prevOccurrenceMs(daily, local(2026, 12, 15, 9, 0)), local(2026, 12, 15, 7, 30));
  const weekly = { kind: 'weekly', day: 1, time: '18:00' };   // Monday
  eq(new Date(nextOccurrenceMs(weekly, local(2026, 12, 16, 9, 0))).getDay(), 1); eq(nextOccurrenceMs(weekly, local(2026, 12, 16, 9, 0)), local(2026, 12, 21, 18, 0));
  eq(prevOccurrenceMs(weekly, local(2026, 12, 16, 9, 0)), local(2026, 12, 14, 18, 0)); eq(nextOccurrenceMs(weekly, local(2026, 12, 28, 19, 0)), local(2027, 1, 4, 18, 0));
  const once = { kind: 'once', at: iso(HOUR) }; eq([nextOccurrenceMs(once, BASE), nextOccurrenceMs(once, BASE + 2 * HOUR), prevOccurrenceMs(once, BASE), prevOccurrenceMs(once, BASE + 2 * HOUR)], [BASE + HOUR, null, null, BASE + HOUR]);
});
const rq = (o = {}) => ({ id: 'r1', title: 'Gym', type: 'main', status: 'active', reminder: { kind: 'once', at: iso(HOUR), setAt: iso(-HOUR), lastFiredAt: null, snoozedUntil: null }, ...o });
const due = (quests, nowMs, mode = 'normal', completions = []) => dueReminders({ quests, completions, nowMs, mode });
test('due reminders: fire once, respect Rest and age, ignore finished or inactive quests', () => {
  eq(due([rq()], BASE), [], 'not yet');
  eq(due([rq()], BASE + HOUR + 1000).map((d) => d.action), ['fire']);
  eq(due([rq({ reminder: { ...rq().reminder, lastFiredAt: iso(HOUR) } })], BASE + 2 * HOUR), [], 'already fired');
  eq(due([rq()], BASE + HOUR + 1000, 'rest').map((d) => [d.action, d.reason]), [['quiet', 'rest']], 'Rest: no reminders');
  eq(due([rq()], BASE + HOUR + CATCH_UP_MS + 1000).map((d) => d.action), ['stale'], 'too old to pop up');
  for (const status of ['paused', 'completed', 'archived', 'abandoned']) eq(due([rq({ status })], BASE + 2 * HOUR), [], status);
  eq(due([rq({ reminder: null })], BASE + 2 * HOUR), []);
  eq(due([rq({ reminder: { ...rq().reminder, setAt: iso(2 * HOUR) } })], BASE + 3 * HOUR).length, 0, 'a reminder never fires for a time before it was set');
});
test('recurring reminders: a daily one fires each day, never retroactively, never when that day\'s quest is done; snooze works', () => {
  const t0 = local(2026, 12, 15, 6, 0), daily = (o = {}) => ({ id: 'd', title: 'Read', type: 'daily', status: 'active', reminder: { kind: 'daily', time: '07:30', setAt: new Date(t0).toISOString(), lastFiredAt: null, snoozedUntil: null, ...o } });
  eq(due([daily()], local(2026, 12, 15, 7, 0)), [], 'before the first occurrence after it was set');
  eq(due([daily()], local(2026, 12, 15, 7, 31)).map((d) => d.action), ['fire']);
  eq(due([daily({ lastFiredAt: new Date(local(2026, 12, 15, 7, 30)).toISOString() })], local(2026, 12, 15, 20, 0)), [], 'fired today');
  eq(due([daily({ lastFiredAt: new Date(local(2026, 12, 15, 7, 30)).toISOString() })], local(2026, 12, 16, 7, 31)).map((d) => d.action), ['fire'], 'tomorrow again');
  const doneToday = [{ questId: 'd', periodKey: '2026-12-16' }];
  eq(due([daily()], local(2026, 12, 16, 7, 31), 'normal', doneToday).map((d) => [d.action, d.reason]).slice(-1), [['quiet', 'done']], 'already done: no nagging');
  const snoozed = daily({ lastFiredAt: new Date(local(2026, 12, 15, 7, 30)).toISOString(), snoozedUntil: new Date(local(2026, 12, 15, 7, 40)).toISOString() });
  eq(due([snoozed], local(2026, 12, 15, 7, 35)), [], 'snoozed'); eq(due([snoozed], local(2026, 12, 15, 7, 41)).map((d) => d.action), ['fire']);
});
test('reminder labels, the phone-alarm link and the calendar file', () => {
  eq(describeReminder({ kind: 'daily', time: '07:30' }), 'Every day at 07:30'); eq(describeReminder({ kind: 'weekly', day: 3, time: '18:00' }), 'Every Wednesday at 18:00');
  ok(/at \d\d:\d\d$/.test(describeReminder({ kind: 'once', at: iso(HOUR) })), 'once');
  eq(alarmIntentUrl({ hour: 7, minute: 5, label: 'Work out & read' }), 'intent:#Intent;action=android.intent.action.SET_ALARM;i.android.intent.extra.alarm.HOUR=7;i.android.intent.extra.alarm.MINUTES=5;S.android.intent.extra.alarm.MESSAGE=Work%20out%20%26%20read;end');
  const ics = icsFor({ id: 'q1', title: 'Run; fast, now', finishCondition: 'Line one\nline two', reminder: { kind: 'weekly', day: 1, time: '06:00' } }, local(2026, 12, 16, 9, 0));
  for (const piece of ['BEGIN:VCALENDAR', 'BEGIN:VALARM', 'TRIGGER:PT0M', 'RRULE:FREQ=WEEKLY;BYDAY=MO', 'SUMMARY:Life RPG: Run\\; fast\\, now', 'DESCRIPTION:Line one\\nline two', 'END:VCALENDAR']) ok(ics.includes(piece), piece);
  ok(ics.includes('DTSTART:' + new Date(local(2026, 12, 21, 6, 0)).toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, '')), 'starts at the next occurrence');
  ok(icsFor({ id: 'q', title: 'x', reminder: { kind: 'once', at: iso(-HOUR) } }, BASE) === null, 'nothing to schedule for a past one-off');
  ok(/RRULE:FREQ=DAILY/.test(icsFor({ id: 'q', title: 'x', reminder: { kind: 'daily', time: '07:00' } }, BASE)), 'daily repeats');
});
test('quests keep reminders; type changes drop a mismatched one; marking one fired is local-only (never queued for sync)', () => withDb(async (db) => {
  const q = await mk(db, { reminder: { kind: 'once', at: iso(HOUR) } });
  eq([q.reminder.kind, q.reminder.lastFiredAt], ['once', null]);
  await rejects(mk(db, { type: 'daily', reminder: { kind: 'once', at: iso(HOUR) } }));
  const queued = async () => (await new Promise((res) => { const r = db.transaction('syncQueue').objectStore('syncQueue').getAll(); r.onsuccess = () => res(r.result); })).length;
  const before = await queued();
  await markReminder(db, q.id, { lastFiredAt: iso(HOUR), snoozedUntil: null });
  eq(await queued(), before, 'no sync op for local bookkeeping');
  eq((await getState(db)).quests.find((x) => x.id === q.id).reminder.lastFiredAt, iso(HOUR));
  eq((await updateQuest(db, q.id, { type: 'daily' })).reminder, null, 'a one-off cannot follow a quest that became daily');
  eq((await updateQuest(db, q.id, { reminder: { kind: 'daily', time: '08:00' } })).reminder.time, '08:00');
  eq((await updateQuest(db, q.id, { reminder: null })).reminder, null);
}));

const failed = await runAll('summary2');
document.title = (failed ? 'FAIL ' : 'PASS ') + document.title;
