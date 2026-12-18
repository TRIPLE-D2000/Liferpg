// Discipline: pure rules. No DOM, no database, no clock of its own (callers pass time in).
// Philosophy: consequences for commitments the player chose, always with a calm path to recover; nothing here ever
// deducts earned XP, removes levels, creates Gold debt, or punishes rest.
import { GOLD_BY_TIER, RECURRING } from './gameLogic.js';

export const HOUR = 3600000, DAY = 86400000;
export const INTENSITIES = {
  relaxed: { label: 'Relaxed', blurb: 'Recovery only. No Gold is ever deducted. After a missed commitment you complete one small quest.' },
  standard: { label: 'Standard', blurb: 'A small Gold penalty (5 to 25) and a recovery task of one standard quest. Several misses in a short time add a 24 hour cooldown on starting new challenges.' },
  strict: { label: 'Strict', blurb: 'A larger Gold penalty (up to 50) and two standard quests to recover. Two misses in a short time add a 48 hour cooldown and pause cosmetic effects for 48 hours.' },
};
export const DEFAULT_TRIGGERS = { deadlines: true, abandon: true };
export const POINTS_BY_TIER = { small: 1, standard: 2, meaningful: 3, major: 4 };   // recovery points: 2 points = one standard quest
export const GOLD_PER_POINT = 10, CLEAR_CAP = 30;
export const PENALTY_DAYS = { normal: 14, gentle: 7 };
export const FORGIVE_DAYS = { relaxed: 7, standard: 7, strict: 14 };
export const REPEAT_WINDOW_DAYS = 14;
export const DEADLINE_TYPES = ['main', 'milestone', 'side'];   // recurring quests reset on their own, so they never carry deadlines
const clamp = (n, lo, hi) => Math.max(lo, Math.min(hi, n));
const ms = (iso) => Date.parse(iso);
const iso = (n) => new Date(n).toISOString();

export const settingsOf = (profile) => ({
  enabled: !!(profile && profile.disciplineEnabled),
  intensity: (profile && INTENSITIES[profile.disciplineIntensity] ? profile.disciplineIntensity : 'standard'),
  triggers: { ...DEFAULT_TRIGGERS, ...((profile && profile.disciplineTriggers) || {}) },
  enabledAt: profile && profile.disciplineEnabledAt ? ms(profile.disciplineEnabledAt) : 0,
});

// The mode in force at an instant, from the immutable mode-change log (never from the current mode).
export function modeAt(modeEvents, instantIso) {
  const t = ms(instantIso);
  let mode = 'normal', best = -Infinity;
  for (const e of modeEvents || []) { const at = ms(e.at); if (at <= t && at >= best) { best = at; mode = e.mode; } }
  return mode;
}

export const eventId = (kind, sourceId, instantIso) => `ev:${kind}:${sourceId}:${instantIso}`;
const KIND_KEY = { deadline_missed: 'deadline', abandoned: 'abandon', challenge_failed: 'challenge' };   // the id uses one short, fixed word per kind

// What a penalty would involve. repeats = earlier punishable events inside the repeat window.
export function planFor({ intensity, mode, effortTier, repeats = 0 }) {
  const value = GOLD_BY_TIER[effortTier] ?? 5;
  if (mode === 'gentle' || intensity === 'relaxed') {
    return { gold: 0, points: 1, cooldownHours: 0, cosmeticOffHours: 0, days: mode === 'gentle' ? PENALTY_DAYS.gentle : PENALTY_DAYS.normal, fallbackPoints: 0 };
  }
  if (intensity === 'standard') {
    return { gold: clamp(Math.round(value / 2), 5, 25), points: 2, cooldownHours: repeats + 1 >= 3 ? 24 : 0, cosmeticOffHours: 0, days: PENALTY_DAYS.normal, fallbackPoints: 2 };
  }
  const again = repeats + 1 >= 2;
  return { gold: clamp(value, 5, 50), points: 4, cooldownHours: again ? 48 : 0, cosmeticOffHours: again ? 48 : 0, days: PENALTY_DAYS.normal, fallbackPoints: 2 };
}

export function countRepeats(events, beforeIso) {
  const end = ms(beforeIso), start = end - REPEAT_WINDOW_DAYS * DAY;
  return (events || []).filter((e) => e.outcome === 'penalty' && ms(e.occurredAt) >= start && ms(e.occurredAt) < end).length;
}

export function buildEvent({ kind, quest, occurredAt, settings, mode, nowMs }) {
  return {
    id: eventId(KIND_KEY[kind], quest.id, occurredAt), kind, sourceType: 'quest', sourceId: quest.id, occurredAt, detectedAt: iso(nowMs),
    questTitleSnapshot: quest.title, effortTier: quest.effortTier, intensity: settings.intensity, mode,
    outcome: mode === 'rest' ? 'excused_rest' : 'penalty',
  };
}

// Missed deadlines. A deadline counts only if the player set it while Discipline was on (deadlineConsent), it passed while
// Discipline was on, the quest is still a live commitment (active or already finished), and it was not met in time.
export function detectDeadlineEvents({ quests, completions, settings, modeEvents, eventIds, nowMs }) {
  if (!settings.enabled || !settings.triggers.deadlines) return [];
  const out = [];
  for (const q of quests) {
    if (!q.deadlineAt || !q.deadlineConsent || q.deadlineExcused || RECURRING.has(q.type)) continue;
    if (q.status !== 'active' && q.status !== 'completed') continue;           // paused, archived, abandoned: never punished
    const due = ms(q.deadlineAt);
    if (due > nowMs || due < settings.enabledAt) continue;                      // not due yet, or it fell due while Discipline was off
    const done = completions.find((c) => c.questId === q.id);
    if (done && ms(done.completedAt) <= due) continue;                          // met in time
    const id = eventId('deadline', q.id, q.deadlineAt);
    if (eventIds.has(id)) continue;                                             // one deadline, one event, ever
    out.push(buildEvent({ kind: 'deadline_missed', quest: q, occurredAt: q.deadlineAt, settings, mode: modeAt(modeEvents, q.deadlineAt), nowMs }));
  }
  return out;
}

export function buildPenalty(event, plan, nowMs) {
  return { id: 'pen:' + event.id, eventId: event.id, status: 'pending', createdAt: iso(nowMs), expiresAt: iso(nowMs + PENALTY_DAYS.normal * DAY),
    plan, components: null, acknowledgedAt: null, activeFrom: null, clearedAt: null, clearedBy: null };
}

export const tierPoints = (c) => POINTS_BY_TIER[c.effortTier] ?? (c.xpAwarded >= 50 ? 4 : c.xpAwarded >= 25 ? 3 : c.xpAwarded >= 10 ? 2 : 1);
export const pointsNeeded = (p) => (p.components ? p.components.recoveryPoints : p.plan.points);

// Recovery is DERIVED from the completion history, so nothing is counted twice. Each completion feeds the oldest penalty
// that still needs points (overflow carries on to the next).
export function allocateRecovery(penalties, completions) {
  const list = penalties.filter((p) => p.status === 'active' || p.clearedBy === 'recovery').sort((a, b) => ms(a.activeFrom) - ms(b.activeFrom));
  const res = new Map(list.map((p) => [p.id, { earned: 0, satisfiedAt: null }]));
  for (const c of [...completions].sort((a, b) => ms(a.completedAt) - ms(b.completedAt))) {
    let pts = tierPoints(c);
    for (const p of list) {
      if (pts <= 0) break;
      const r = res.get(p.id);
      if (ms(c.completedAt) < ms(p.activeFrom) || r.earned >= pointsNeeded(p)) continue;
      const take = Math.min(pts, pointsNeeded(p) - r.earned);
      r.earned += take; pts -= take;
      if (r.earned >= pointsNeeded(p) && !r.satisfiedAt) r.satisfiedAt = c.completedAt;
    }
  }
  return res;
}

// Status changes that follow from the data alone (idempotent; safe to run any number of times).
export function settlePenalties({ penalties, events, completions, nowMs }) {
  const out = [], evById = new Map(events.map((e) => [e.id, e])), alloc = allocateRecovery(penalties, completions);
  for (const p of penalties) {
    if (p.status === 'pending') { if (nowMs >= ms(p.expiresAt)) out.push({ id: p.id, patch: { status: 'expired', clearedAt: iso(nowMs), clearedBy: 'expired' } }); continue; }
    if (p.status !== 'active') continue;
    const ev = evById.get(p.eventId);
    const late = ev && ev.sourceType === 'quest' ? completions.find((c) => c.questId === ev.sourceId && ms(c.completedAt) >= ms(ev.occurredAt)) : null;
    const a = alloc.get(p.id);
    if (late) out.push({ id: p.id, patch: { status: 'cleared', clearedAt: late.completedAt, clearedBy: 'completed_late' } });   // finishing the postponed commitment
    else if (a && a.satisfiedAt) out.push({ id: p.id, patch: { status: 'cleared', clearedAt: a.satisfiedAt, clearedBy: 'recovery' } });
    else if (nowMs >= ms(p.expiresAt)) out.push({ id: p.id, patch: { status: 'expired', clearedAt: p.expiresAt, clearedBy: 'expired' } });
  }
  return out;
}

export function restrictionsAt(penalties, nowMs) {
  let cooldownUntil = 0, cosmeticOffUntil = 0;
  for (const p of penalties) {
    if (p.status !== 'active' || !p.components) continue;
    if (p.components.cooldownUntil) cooldownUntil = Math.max(cooldownUntil, ms(p.components.cooldownUntil));
    if (p.components.cosmeticOffUntil) cosmeticOffUntil = Math.max(cosmeticOffUntil, ms(p.components.cosmeticOffUntil));
  }
  return { challengeCooldownUntil: cooldownUntil > nowMs ? iso(cooldownUntil) : null, cosmeticOffUntil: cosmeticOffUntil > nowMs ? iso(cosmeticOffUntil) : null };
}

export function forgivenessAvailable(penalties, intensity, nowMs) {
  const used = penalties.filter((p) => p.clearedBy === 'forgiveness').map((p) => ms(p.clearedAt));
  const last = used.length ? Math.max(...used) : null, gap = (FORGIVE_DAYS[intensity] ?? 7) * DAY;
  return last === null || nowMs - last >= gap ? { available: true, nextAt: null } : { available: false, nextAt: iso(last + gap) };
}

export function clearCost(penalty, earned) {
  const remaining = Math.max(0, pointsNeeded(penalty) - earned);
  return { remaining, cost: Math.min(CLEAR_CAP, remaining * GOLD_PER_POINT) };
}

// Deadline picker rules (pure): future, only for quests that can carry one, and only while Discipline is on.
export function validateDeadline({ type, deadlineAt, nowMs, enabled }) {
  if (deadlineAt === null || deadlineAt === undefined || deadlineAt === '') return null;
  if (!enabled) throw new Error('Turn on Discipline in Profile before setting a deadline.');
  if (!DEADLINE_TYPES.includes(type)) throw new Error('Daily and weekly quests reset by themselves, so they cannot have a deadline.');
  const t = Date.parse(deadlineAt);
  if (Number.isNaN(t)) throw new Error('That deadline is not a valid date and time.');
  if (t < nowMs + 5 * 60000) throw new Error('A deadline must be at least 5 minutes from now.');
  return iso(t);
}

// Plain-language explanation shown BEFORE anything is applied.
export function describePenalty(penalty, event, balance = null) {
  const plan = penalty.plan, name = `"${event.questTitleSnapshot}"`;
  const trigger = event.kind === 'abandoned' ? `You abandoned ${name}, which had a deadline you set.`
    : event.kind === 'challenge_failed' ? `The challenge ${name} ended without meeting its target.` : `The deadline you set for ${name} passed before it was finished.`;
  const why = event.mode === 'gentle' ? 'You were in Gentle mode when this happened, so the consequence is recovery only.'
    : event.intensity === 'relaxed' ? 'Discipline is set to Relaxed, so the consequence is recovery only.'
    : `Discipline is set to ${INTENSITIES[event.intensity].label}, and this was a commitment you chose.`;
  const will = [];
  if (plan.gold > 0) will.push(balance !== null && balance < plan.gold
    ? `${plan.gold} Gold would be deducted, but you only have ${balance}, so no Gold is taken. You get ${plan.fallbackPoints} extra recovery points instead.`
    : `${plan.gold} Gold is deducted once. It never goes below zero.`);
  will.push(`Recovery: earn ${plan.points} recovery points (a small quest is 1, a standard quest is 2, a meaningful quest is 3, a major quest is 4).`);
  if (plan.cooldownHours) will.push(`You cannot start new challenges for ${plan.cooldownHours} hours.`);
  if (plan.cosmeticOffHours) will.push(`Cosmetic effects pause for ${plan.cosmeticOffHours} hours. You keep everything you own.`);
  will.push(`It clears by itself after ${plan.days} days.`);
  return { title: event.kind === 'abandoned' ? 'A quest was abandoned' : 'A deadline was missed', trigger, why, will,
    recover: `Finish any quests worth the recovery points, finish the quest itself, pay ${GOLD_PER_POINT} Gold per remaining point (at most ${CLEAR_CAP}), or use forgiveness. Your XP and level are never reduced.` };
}

export const deadlineInfo = (q, completion, nowMs, mode) => {
  if (!q.deadlineAt) return null;
  const due = ms(q.deadlineAt);
  if (completion) return { state: ms(completion.completedAt) <= due ? 'met' : 'late', due: q.deadlineAt };
  if (q.deadlineExcused) return { state: 'excused', due: q.deadlineAt };
  if (due <= nowMs) return { state: 'missed', due: q.deadlineAt };
  return { state: 'upcoming', due: q.deadlineAt, soon: mode !== 'rest' && due - nowMs < DAY };   // no urgency styling in Rest mode
};
