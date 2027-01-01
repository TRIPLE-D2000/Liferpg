// Personality: titles, rarities, icons and the welcome message. Pure (no DOM, no database): the screens just display it.
// Tone rules: encouraging, never guilt-based, never nags. Returning after a break is always celebrated, never penalised.
import { RECURRING, periodKeyFor, localDayKey, EFFORT_ORDER } from './gameLogic.js';

export const LEVEL_TITLES = ['Newcomer', 'Apprentice', 'Adventurer', 'Trailblazer', 'Hero', 'Champion', 'Paragon', 'Legend'];
export const levelTitle = (level) => LEVEL_TITLES[Math.min(Math.max(level, 1), LEVEL_TITLES.length) - 1];

// Effort tier -> quest "rarity" (how the card looks). Type -> icon and a short flavour tag.
export const RARITY = {
  small: { name: 'Common', cls: 'r-common' }, standard: { name: 'Uncommon', cls: 'r-uncommon' },
  meaningful: { name: 'Rare', cls: 'r-rare' }, major: { name: 'Epic', cls: 'r-epic' },
};
export const TYPE_STYLE = {
  main: { icon: '\uD83D\uDC51', tag: 'Main story' }, milestone: { icon: '\uD83D\uDEA9', tag: 'Milestone' },
  daily: { icon: '\u2600\uFE0F', tag: 'Daily ritual' }, weekly: { icon: '\uD83D\uDCC5', tag: 'Weekly trial' }, side: { icon: '\uD83E\uDDED', tag: 'Side quest' },
};
export const ATTR_STYLE = {
  craft: { icon: '\uD83D\uDD28', color: '#f0b84a', blurb: 'Making and building' }, body: { icon: '\uD83D\uDCAA', color: '#ef7f6c', blurb: 'Strength and energy' },
  mind: { icon: '\uD83E\uDDE0', color: '#6fb1ff', blurb: 'Learning and focus' }, order: { icon: '\uD83D\uDCCB', color: '#58b8a6', blurb: 'Habits and tidiness' },
};

export function greeting(date) {
  const h = date.getHours();
  return h < 5 ? 'Still up' : h < 12 ? 'Good morning' : h < 18 ? 'Good afternoon' : 'Good evening';
}

export const SPARKS = [
  'Small steps still count as steps.', 'You do not have to be perfect, just present.', 'Progress is quiet. It adds up anyway.',
  'Start with the easiest thing on your list.', 'Rest is part of the plan, too.', 'Every quest you finish is a story you get to keep.',
  'Showing up is the hard part, and you are here.', 'One good action makes the next one easier.', 'Be kind to yourself today. Then do one small thing.',
  'The main character does not rush. They keep going.', 'Today is a fresh page.', 'You are building something, one quest at a time.',
];
const hash = (s) => [...s].reduce((n, c) => (n * 31 + c.charCodeAt(0)) >>> 0, 7);
export const dailySpark = (dayKey) => SPARKS[hash(dayKey) % SPARKS.length];

// The smallest active quest that is not already done for its period: the friendliest place to start.
export function nextQuest(quests, completions, now) {
  const open = quests.filter((q) => q.status === 'active' && !(RECURRING.has(q.type) && completions.some((c) => c.questId === q.id && c.periodKey === periodKeyFor(q.type, now))));
  return open.sort((a, b) => EFFORT_ORDER.indexOf(a.effortTier) - EFFORT_ORDER.indexOf(b.effortTier) || a.createdAt.localeCompare(b.createdAt))[0] || null;
}

export function welcomeFor({ name, quests, completions, now, mode, weekCount, weekTarget, level, xpToNext }) {
  const dayKey = localDayKey(now);
  const last = completions.reduce((m, c) => Math.max(m, Date.parse(c.completedAt)), 0);
  const daysAway = last ? Math.floor((now.getTime() - last) / 86400000) : null;
  const doneToday = completions.some((c) => localDayKey(new Date(c.completedAt)) === dayKey);
  const next = mode === 'rest' ? null : nextQuest(quests, completions, now);
  let line;
  if (mode === 'rest') line = 'You are resting. Nothing is due. Come back whenever you are ready.';
  else if (daysAway === null) line = 'Your story starts here. One small quest is all it takes.';
  else if (daysAway >= 3) line = 'Welcome back. Every return counts. Start with something small.';
  else if (doneToday) line = `Nice work today. ${weekCount} of ${weekTarget} active days this week.`;
  else line = `${xpToNext} XP to level ${level + 1}. One quest moves you closer.`;
  return { dayKey, hello: `${greeting(now)}, ${name || 'Player'}.`, line, spark: dailySpark(dayKey), next };
}
