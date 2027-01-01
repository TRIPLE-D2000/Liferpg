// DOM rendering only. Text is always inserted as text nodes (no innerHTML).
import { CATEGORIES, SLOTS, itemsIn } from './cosmetics.js';
import { settingsOf, INTENSITIES, allocateRecovery, clearCost, forgivenessAvailable, restrictionsAt, deadlineInfo, pointsNeeded } from './discipline.js';
import { describeReminder } from './reminders.js';
import { initialOf } from './profile.js';
import { resetStatus, niceDate } from './resetPolicy.js';
import { levelTitle, RARITY, TYPE_STYLE, ATTR_STYLE, welcomeFor } from './flavor.js';
import { EFFORT_TIERS, QUEST_TYPES, RECURRING, MODES, levelProgress, periodKeyFor, formatLocal, prepareBoard, weeklyConsistency, goldBalance, buildHistory } from './gameLogic.js';

const $ = (s) => document.querySelector(s);

export function el(tag, props = {}, ...kids) {
  const n = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (k === 'class') n.className = v;
    else if (k.startsWith('on')) n.addEventListener(k.slice(2), v);
    else if (v !== false && v != null) n.setAttribute(k, v === true ? '' : v);
  }
  n.append(...kids.flat().filter((x) => x != null));
  return n;
}

const bar = (pct, mini) => el('div', { class: 'bar' + (mini ? ' mini' : '') }, el('div', { class: 'fill', style: `width:${pct}%` }));

export function showScreen(name) {
  for (const s of ['home', 'rewards', 'style', 'profile']) $(`#screen-${s}`).hidden = s !== name;
  document.querySelectorAll('.tabs button').forEach((b) => b.classList.toggle('on', b.dataset.screen === name));
}

let toastTimer;
export function toast(msg, isError = false) {
  const t = $('#toast');
  t.textContent = msg; t.className = isError ? 'err' : ''; t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { t.hidden = true; }, 3500);
}

export function confirmDialog(title, body, okLabel = 'Confirm') {
  const d = $('#confirm-dialog');
  d.querySelector('h3').textContent = title;
  d.querySelector('p').textContent = body;
  d.querySelector('[value=ok]').textContent = okLabel;
  return new Promise((res) => {
    d.addEventListener('close', () => res(d.returnValue === 'ok'), { once: true });
    d.returnValue = 'cancel';
    d.showModal();
  });
}

export function fillQuestForm() {
  const f = $('#quest-form');
  const opts = (sel, pairs) => sel.replaceChildren(...pairs.map(([v, t]) => el('option', { value: v }, t)));
  opts(f.elements.type, Object.entries(QUEST_TYPES));
  opts(f.elements.effortTier, Object.entries(EFFORT_TIERS).map(([k, t]) => [k, `${t.label} (${t.xp} XP)`]));
}
export function setAttributeOptions(attributes) {
  $('#quest-form').elements.attributeId.replaceChildren(...attributes.map((a) => el('option', { value: a.id }, a.name)));
}

const act = (label, fn, cls = '') => el('button', { class: ('sm ' + cls).trim(), onclick: fn }, label);
const MODE_LABEL = (m) => m[0].toUpperCase() + m.slice(1);

export function renderHome(s, h) {
  const root = $('#screen-home');
  const mode = s.profile.difficultyMode, st = settingsOf(s.profile);
  const fmtWhen = (iso) => new Date(iso).toLocaleString([], { weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
  const extraBadges = (q) => {   // deadline and reminder badges; no urgency styling and no reminder badges while resting
    const out = [], info = deadlineInfo(q, s.completions.find((c) => c.questId === q.id), s.now.getTime(), mode);
    if (info) out.push(el('span', { class: 'badge' + (info.soon ? ' warn' : '') }, info.state === 'upcoming' ? `Due ${fmtWhen(info.due)}` : info.state === 'missed' ? 'Deadline passed' : info.state === 'excused' ? 'Deadline excused' : info.state === 'met' ? 'Done in time' : 'Finished late'));
    if (q.reminder && mode !== 'rest') out.push(el('span', { class: 'badge' }, 'Reminder: ' + describeReminder(q.reminder)));
    return out;
  };
  const pendingCount = (s.penalties || []).filter((p) => p.status === 'pending').length;
  const noticeBar = pendingCount && mode !== 'rest' ? el('div', { class: 'notice-bar' }, el('span', {}, `You have ${pendingCount} discipline notice${pendingCount === 1 ? '' : 's'} to review. Nothing happens until you do.`), act('Review', h.onReviewPenalty)) : null;
  const lp = levelProgress(s.profile.totalXp);
  const attrName = Object.fromEntries(s.attributes.map((a) => [a.id, a.name]));
  const board = prepareBoard(s.quests, mode, { filter: h.filter, showAnyway: h.showAnyway, expanded: h.expanded });
  const wc = weeklyConsistency(s.completions, s.now, s.profile.weeklyTargetDays);
  const badges = (q) => el('div', { class: 'badges' },
    el('span', { class: 'badge' }, QUEST_TYPES[q.type]),
    el('span', { class: 'badge rar' }, RARITY[q.effortTier].name),
    el('span', { class: 'badge' }, attrName[q.attributeId] || q.attributeId),
    el('span', { class: 'badge xp' }, `+${q.xpReward} XP`), ...extraBadges(q));

  const card = ({ quest: q, collapsed }) => {
    if (collapsed) {
      return el('article', { class: `quest soft ${RARITY[q.effortTier].cls}` }, el('div', { class: 'qhead' }, el('span', { class: 'qicon' }, TYPE_STYLE[q.type].icon), el('h3', {}, q.title)),
        el('div', { class: 'badges' }, el('span', { class: 'badge' }, EFFORT_TIERS[q.effortTier].label)),
        act('Show quest', () => h.onExpand(q.id)));
    }
    const done = RECURRING.has(q.type) && s.completions.some((c) => c.questId === q.id && c.periodKey === periodKeyFor(q.type, s.now));
    return el('article', { class: `quest ${RARITY[q.effortTier].cls} type-${q.type}` },
      el('div', { class: 'qhead' }, el('span', { class: 'qicon', title: TYPE_STYLE[q.type].tag }, TYPE_STYLE[q.type].icon), el('h3', {}, q.title)),
      q.finishCondition ? el('p', {}, q.finishCondition) : null,
      badges(q),
      el('button', { class: 'primary', disabled: done, onclick: () => h.onComplete(q) }, done ? (q.type === 'daily' ? 'Done today' : 'Done this week') : 'Complete'),
      el('div', { class: 'actions' },
        act('Edit', () => h.onEdit(q)), act('Pause', () => h.onStatus(q, 'pause')),
        act('Archive', () => h.onStatus(q, 'archive')), st.enabled ? act('Abandon', () => h.onAbandon(q)) : null,
        act('Delete quest', () => h.onDelete(q), 'danger')),
      q.reminder && mode !== 'rest' ? el('div', { class: 'actions' }, act('Add to calendar', () => h.onCalendar(q)), h.isAndroid ? act('Set phone alarm', () => h.onAlarm(q)) : null) : null);
  };

  const list = (title, quests, buttons) => (quests.length
    ? el('details', { class: 'manage' }, el('summary', {}, `${title} (${quests.length})`),
      ...quests.map((q) => el('div', { class: 'mrow' }, el('span', {}, q.title), el('div', { class: 'actions' }, ...buttons(q)))))
    : null);
  const withStatus = (st) => s.quests.filter((q) => q.status === st).sort((a, b) => a.title.localeCompare(b.title));
  const del = (q) => act('Delete quest', () => h.onDelete(q), 'danger');

  const boardNodes = [];
  if (board.resting) {
    boardNodes.push(el('div', { class: 'rest' },
      el('p', {}, 'Rest is part of the schedule. No quests required today.'),
      act(h.showAnyway ? 'Hide quests' : 'View quests anyway', h.onToggleRest)));
  }
  if (board.items.length) boardNodes.push(...board.items.map(card));
  else if (!board.resting) boardNodes.push(el('p', { class: 'empty' }, 'No quests here yet. Create one to start earning XP.'));
  else if (h.showAnyway) boardNodes.push(el('p', { class: 'empty' }, 'No active quests to show.'));

  const w = welcomeFor({ name: s.profile.displayName, quests: s.quests, completions: s.completions, now: s.now, mode, weekCount: wc.count, weekTarget: wc.target, level: lp.level, xpToNext: lp.span - lp.into });
  const welcomeNode = h.welcomeDay === w.dayKey ? null : el('div', { class: 'welcome' },
    el('button', { class: 'wx', type: 'button', 'aria-label': 'Hide this message', onclick: h.onDismissWelcome }, '\u2715'),
    el('p', { class: 'hello' }, w.hello), el('p', { class: 'wline' }, w.line),
    w.next ? el('p', { class: 'wnext' }, `A gentle place to start: "${w.next.title}" (+${w.next.xpReward} XP)`) : null,
    el('p', { class: 'wspark' }, w.spark));

  // Optional sections are null when empty; filter them out (replaceChildren would print "null").
  root.replaceChildren(...[
    noticeBar,
    welcomeNode,
    el('div', { class: 'hero ' + ((s.look && s.look.xpbar) || '') },
      identityNode(s.profile, s.look, lp, h),
      el('div', { class: 'lvlrow' }, el('p', { class: 'lvl' }, `Level ${lp.level}`), el('span', { class: 'ltitle' }, levelTitle(lp.level))),
      el('p', { class: 'sub' }, `${lp.into} of ${lp.span} XP to level ${lp.level + 1}. Total ${s.profile.totalXp} XP.`),
      xpBar(lp),
      el('p', { class: 'goldchip' }, `${goldBalance(s.currencyLedger)} Gold`)),
    el('div', { class: 'week' },
      el('b', {}, `${wc.count} / ${wc.target} active days this week`),
      el('div', { class: 'dots' }, wc.days.map((d, i) => el('span', { class: 'dot' + (d.active ? ' on' : '') + (d.today ? ' today' : ''), title: d.key }, 'MTWTFSS'[i]))),
      bar(wc.pct, true),
      el('p', { class: 'sub' }, wc.message)),
    el('h2', {}, 'Attributes'),
    el('div', { class: 'attrs' }, s.attributes.map((a) => {
      const ap = levelProgress(a.totalXp);
      const style = ATTR_STYLE[a.id] || { icon: '\u2728', color: '#f0b84a' };
      return el('div', { class: 'attr', style: `--attr:${style.color}` },
        el('div', { class: 'attrhead' }, el('span', { class: 'aico' }, style.icon), el('b', {}, a.name), el('em', {}, `Lv ${ap.level}`)),
        el('span', {}, `${a.totalXp} XP`), bar(ap.pct, true));
    })),
    el('h2', {}, `Quest board${mode === 'normal' ? '' : ' (' + MODE_LABEL(mode) + ' mode)'}`),
    el('div', { class: 'chips' }, [['all', 'All'], ...Object.entries(QUEST_TYPES)].map(([k, t]) =>
      el('button', { 'aria-pressed': String(h.filter === k), onclick: () => h.onFilter(k) }, t))),
    ...boardNodes,
    el('button', { class: 'primary new', onclick: h.onNew }, 'New quest'),
    list('Paused quests', withStatus('paused'), (q) => [act('Resume', () => h.onStatus(q, 'resume')), act('Archive', () => h.onStatus(q, 'archive')), del(q)]),
    list('Completed quests', withStatus('completed'), (q) => [act('Archive', () => h.onStatus(q, 'archive')), del(q)]),
    list('Archived quests', withStatus('archived'), (q) => [act('Restore', () => h.onStatus(q, 'restore')), del(q)]),
    list('Abandoned quests', withStatus('abandoned'), (q) => [act('Restore', () => h.onStatus(q, 'restore')), del(q)]),
  ].filter(Boolean));
}

export function renderProfile(s, h) {
  const root = $('#screen-profile');
  const attrName = Object.fromEntries(s.attributes.map((a) => [a.id, a.name]));
  const history = [...s.completions].sort((a, b) => b.completedAt.localeCompare(a.completedAt));
  root.replaceChildren(
    ...profileCardNodes(s, h),
    ...accountNodes(s.account, h, s.sync),
    el('h2', {}, 'Mode'),
    el('div', { class: 'modes' }, MODES.map((m) =>
      el('button', { 'aria-pressed': String(s.profile.difficultyMode === m), onclick: () => h.onMode(m) }, MODE_LABEL(m)))),
    el('p', { class: 'sub' }, 'Normal shows everything. Gentle puts small tasks first. Rest hides the board and pauses Gold.'),
    el('h2', {}, 'Weekly target'),
    el('select', { class: 'inline', 'aria-label': 'Active days per week', onchange: (e) => h.onTarget(Number(e.target.value)) },
      [1, 2, 3, 4, 5, 6, 7].map((n) => el('option', { value: String(n), selected: n === s.profile.weeklyTargetDays }, `${n} active ${n === 1 ? 'day' : 'days'} per week`))),
    ...disciplineNodes(s, h),
    ...reminderNodes(s, h),
    el('h2', {}, 'Data backup'),
    el('div', { class: 'data-actions' },
      el('button', { onclick: h.onExport }, 'Export JSON'),
      el('button', { onclick: h.onImport }, 'Import JSON')),
    ...staleBackupNodes(s.sync, h),
    ...resetNodes(h, s),
    el('h2', {}, 'Completion history'),
    history.length
      ? el('ul', { class: 'log' }, history.map((c) => el('li', {},
        el('div', {}, el('b', {}, c.questTitleSnapshot), el('br'), el('small', {}, `${attrName[c.attributeId] || c.attributeId}, ${formatLocal(c.completedAt)}`)),
        el('span', { class: 'gain' }, `+${c.xpAwarded} XP` + (c.goldAwarded > 0 ? `, +${c.goldAwarded} Gold` : '')))))
      : el('p', { class: 'empty' }, 'Nothing completed yet. Finished quests will appear here.'));
}

export function renderRewards(s, h) {
  const root = $('#screen-rewards');
  const balance = goldBalance(s.currencyLedger);
  const byCost = (a, b) => a.goldCost - b.goldCost || a.title.localeCompare(b.title);
  const active = s.rewards.filter((r) => r.isActive).sort(byCost);
  const archived = s.rewards.filter((r) => !r.isActive).sort((a, b) => a.title.localeCompare(b.title));
  const history = buildHistory(s);
  const KIND = { earned: 'Earned', spent: 'Spent', refund: 'Refund', adjustment: 'Adjustment' };

  const card = (r) => {
    const short = r.goldCost - balance;
    return el('article', { class: 'quest' },
      el('h3', {}, r.title),
      r.description ? el('p', {}, r.description) : null,
      el('div', { class: 'badges' }, el('span', { class: 'badge xp' }, `${r.goldCost} Gold`)),
      el('button', { class: 'primary', disabled: short > 0, onclick: () => h.onRedeem(r, balance) }, 'Redeem'),
      short > 0 ? el('p', { class: 'sub' }, `You need ${short} more Gold for this reward.`) : null,
      el('div', { class: 'actions' }, act('Edit', () => h.onEditReward(r)), act('Archive', () => h.onArchiveReward(r))));
  };

  root.replaceChildren(...[
    el('div', { class: 'goldhero' },
      el('p', { class: 'amt' }, `${balance} Gold`),
      el('p', { class: 'sub' }, s.profile.difficultyMode === 'rest'
        ? 'Rest mode is on. Quests you finish now still earn XP, but no Gold.'
        : 'Earned by finishing Gold-eligible quests. Spend it on real-world rewards.')),
    el('h2', {}, 'Reward shop'),
    ...(active.length ? active.map(card) : [el('p', { class: 'empty' }, 'No rewards yet. Add something you would genuinely enjoy, like a favorite meal or a free evening.')]),
    el('button', { class: 'primary new', onclick: h.onNewReward }, 'New reward'),
    archived.length
      ? el('details', { class: 'manage' }, el('summary', {}, `Archived rewards (${archived.length})`),
        ...archived.map((r) => el('div', { class: 'mrow' }, el('span', {}, `${r.title} (${r.goldCost} Gold)`),
          el('div', { class: 'actions' }, act('Restore', () => h.onRestoreReward(r))))))
      : null,
    el('h2', {}, 'Gold history'),
    history.length
      ? el('ul', { class: 'log' }, history.map((x) => el('li', {},
        el('div', {}, el('b', {}, x.title), el('br'),
          el('small', {}, `${KIND[x.kind]}, ${formatLocal(x.createdAt)}${x.kind === 'spent' && x.status === 'refunded' ? ', refunded' : ''}`)),
        el('div', { class: 'hist-right' },
          el('span', { class: x.amount > 0 ? 'credit' : 'debit' }, `${x.amount > 0 ? '+' : '-'}${Math.abs(x.amount)} Gold`),
          x.kind === 'spent' && x.status === 'redeemed' ? act('Refund', () => h.onRefund(x.redemptionId, x.title, Math.abs(x.amount))) : null))))
      : el('p', { class: 'empty' }, 'No Gold activity yet. Finish a quest to earn your first Gold.'),
  ].filter(Boolean));
}

const ACCOUNT_NOTE = 'Optional. Life RPG works fully without an account.';

function accountNodes(a, h, sync) {
  const acct = a || { status: 'loading', message: '' };
  const body = [];
  if (acct.status === 'loading') body.push(el('p', { class: 'sub' }, 'Checking account...'));
  else if (acct.status === 'unavailable') body.push(el('p', { class: 'sub' }, acct.message));
  else if (acct.status === 'signed_in') {
    body.push(el('p', {}, el('b', {}, 'Signed in'), ` as ${acct.user.email}`));
    if (acct.expired) body.push(el('p', { class: 'sub' }, 'Your session has expired. Reconnect to the internet and reopen the app to continue.'));
    body.push(...syncNodes(sync, h));
    body.push(el('div', { class: 'actions sep' }, act('Sign out', h.onSignOut)));   // separated from the sync buttons so they are not mis-tapped
  } else if (acct.status === 'recovery') {
    body.push(el('p', {}, 'Set a new password to finish recovering your account.'));
    body.push(el('div', { class: 'actions' }, act('Set new password', () => h.onOpenAuth('newpassword'))));
  } else {
    if (acct.message) body.push(el('p', { class: 'sub' }, acct.message));
    body.push(el('p', { class: 'sub' }, `${ACCOUNT_NOTE} Sign in to back up your progress to the cloud and use it on your other devices.`));
    body.push(el('div', { class: 'actions' }, act('Sign in', () => h.onOpenAuth('signin')), act('Create account', () => h.onOpenAuth('signup'))));
  }
  return [el('h2', {}, 'Account'), el('div', { class: 'acct' }, ...body)];
}

const AUTH_MODES = {
  signin:      { title: 'Sign in',          submit: 'Sign in',         email: true,  pass: 'Password',     auto: 'current-password', links: [['Create account', 'signup'], ['Forgot password?', 'forgot']] },
  signup:      { title: 'Create account',   submit: 'Create account',  email: true,  pass: 'Password (8+ characters)', auto: 'new-password', links: [['I already have an account', 'signin']] },
  forgot:      { title: 'Reset password',   submit: 'Send reset link', email: true,  pass: null,           auto: 'current-password', links: [['Back to sign in', 'signin']] },
  newpassword: { title: 'Set new password', submit: 'Save password',   email: false, pass: 'New password (8+ characters)', auto: 'new-password', links: [] },
};

export function configureAuthDialog(mode, onSwitch) {
  const m = AUTH_MODES[mode];
  const f = $('#auth-form');
  f.reset();
  $('#auth-title').textContent = m.title;
  $('#auth-submit').textContent = m.submit;
  $('#auth-email-row').hidden = !m.email;
  $('#auth-pass-row').hidden = !m.pass;
  if (m.pass) $('#auth-pass-label').textContent = m.pass;
  f.elements.password.setAttribute('autocomplete', m.auto);
  setAuthMessage('');
  $('#auth-links').replaceChildren(...m.links.map(([label, to]) => el('button', { type: 'button', class: 'sm', onclick: () => onSwitch(to) }, label)));
}

export function setAuthMessage(text, isError = false) {
  const p = $('#auth-msg');
  p.textContent = text;
  p.className = isError ? 'err' : '';
}

const SYNC_TEXT = {
  synced: 'Synced. Your progress is backed up.',
  syncing: 'Syncing...',
  offline: 'Offline. Changes are saved on this device and will sync when you are back online.',
  failed: 'Sync failed.',
  conflict: 'A change was made on two devices. Choose which to keep below.',
  needs_setup: 'Sync is not set up on this device yet.',
  reset_detected: 'Your account was reset on another device. Sync is paused on this device.',
  signed_out: '',
};
const SYNC_PILL = { synced: ['Synced', 'ok'], syncing: ['Syncing', 'warn'], offline: ['Offline', ''], failed: ['Sync failed', 'bad'], conflict: ['Conflict', 'warn'], needs_setup: ['Set up sync', 'warn'], reset_detected: ['Paused', 'bad'] };

export function renderSyncPill(syncStatus, authStatus) {
  const p = $('#sync-pill');
  const show = authStatus === 'signed_in' && SYNC_PILL[syncStatus];
  p.hidden = !show;
  if (show) { p.textContent = SYNC_PILL[syncStatus][0]; p.className = 'pill ' + SYNC_PILL[syncStatus][1]; }
}

function syncNodes(sync, h) {
  if (!sync) return [];
  const out = [el('p', {}, el('b', {}, 'Cloud sync: '), SYNC_TEXT[sync.status] || '')];
  if (sync.status === 'failed' && sync.detail) out.push(el('p', { class: 'sub' }, sync.detail));
  const a = sync.attention;
  if (a && a.pending > 0 && sync.status !== 'synced') out.push(el('p', { class: 'sub' }, `${a.pending} change${a.pending === 1 ? '' : 's'} waiting to sync.`));
  const acts = [];
  if (sync.status === 'needs_setup') acts.push(act('Set up sync', h.onSetupSync, 'primary'));
  else acts.push(act('Sync now', h.onSyncNow));
  if (a && a.failed.length) acts.push(act('Retry failed changes', h.onRetryFailed));
  out.push(el('div', { class: 'actions' }, ...acts));
  if (a) {
    const label = (o) => (o.type.startsWith('settings') ? 'Your settings' : o.type.startsWith('cosmetic') ? `Your ${SLOTS[o.payload.slot] || 'look'} choice` : `"${(o.payload && o.payload.title) || 'An item'}"`);
    for (const c of a.conflicts) {
      out.push(el('div', { class: 'attn' }, el('p', {}, `${label(c)} was changed on two devices.`),
        el('div', { class: 'actions' }, act('Keep this device\'s version', () => h.onResolve(c.seq, 'mine')), act('Use the cloud version', () => h.onResolve(c.seq, 'theirs')))));
    }
    for (const f of a.failed) out.push(el('div', { class: 'attn' }, el('p', {}, `Could not sync ${label(f)}: ${f.message || 'rejected by the server'}.`)));
    for (const n of a.notices) out.push(el('div', { class: 'attn' }, el('p', {}, n.text), el('div', { class: 'actions' }, act('Dismiss', () => h.onDismissNotice(n.id)))));
  }
  return out;
}

// Generic multi-button dialog. Resolves with the chosen option id, or null if dismissed.
export function choiceDialog(title, body, options) {
  const d = $('#choice-dialog');
  $('#choice-title').textContent = title;
  $('#choice-body').textContent = body;
  $('#choice-options').replaceChildren(...options.map((o) => el('button', { type: 'submit', value: o.id, class: o.primary ? 'primary' : '' }, o.label)));
  return new Promise((res) => {
    d.addEventListener('close', () => res(d.returnValue || null), { once: true });
    d.returnValue = '';
    d.showModal();
  });
}

function staleBackupNodes(sync, h) {
  const b = sync && sync.attention && sync.attention.staleBackup;
  if (!b) return [];
  return [el('div', { class: 'attn' },
    el('p', {}, `A backup of the progress this device held before your account was reset on another device (${formatLocal(b.at)}).`),
    el('div', { class: 'actions' }, act('Download it', h.onDownloadStaleBackup), act('Discard it', h.onDiscardStaleBackup)))];
}

function resetNodes(h, s) {
  const st = resetStatus(s.sync && s.sync.attention ? s.sync.attention.lastResetAt : null, s.now.getTime());
  return [
    el('h2', {}, 'Account management'),
    el('div', { class: 'acct danger-zone' },
      el('p', {}, el('b', {}, 'Reset Account')),
      el('p', { class: 'sub' }, 'Erases your Life RPG progress and starts fresh. Your login stays, so you will not need to register again. This is different from signing out, and it does not delete your account. A reset can only be done once every 30 days.'),
      st.allowed ? null : el('p', {}, `Your next reset is available on ${niceDate(st.availableAt)} (in ${st.daysLeft} day${st.daysLeft === 1 ? '' : 's'}).`),
      el('div', { class: 'actions' }, st.allowed ? act('Reset Account...', h.onResetAccount, 'danger') : el('button', { class: 'sm danger', disabled: true }, 'Reset Account...'))),
  ];
}

export function configureResetDialog({ signedIn }) {
  const f = $('#reset-form');
  f.reset();
  $('#reset-step1').hidden = false; $('#reset-step2').hidden = true;
  $('#reset-scope').textContent = signedIn ? 'on this device and in your cloud account' : 'on this device';
  $('#reset-login-note').textContent = signedIn
    ? 'Your login stays. Your other devices are cleared too the next time they sync, and can never bring old progress back. This cannot be undone, and you can only reset once every 30 days.'
    : 'This cannot be undone, and you can only reset once every 30 days.';
  $('#reset-backup-note').textContent = '';
  setResetMessage('');
  $('#reset-confirm').disabled = true;
}

export function showResetStep2() { $('#reset-step1').hidden = true; $('#reset-step2').hidden = false; $('#reset-form').elements.confirm.focus(); }
export function setResetMessage(text, isError = false) { const p = $('#reset-msg'); p.textContent = text; p.className = isError ? 'err' : ''; }
export function setResetBackupNote(text) { $('#reset-backup-note').textContent = text; }

// ---- Style (cosmetics): purely visual, never affects XP, Gold or progress ------------------------------------------
const CONFETTI = ['#f2b84b', '#58b8a6', '#e57a6e', '#8ab4ff', '#c792ea'];
const FX_ICON = { sparkle: '\u2728', confetti: '\uD83C\uDF89', chime: '\uD83D\uDD14' };

function previewNode(item) {
  if (item.vars) return el('div', { class: 'swatches' }, ['--bg', '--panel', '--xp', '--ok'].map((k) => el('span', { class: 'swatch', style: `background:${item.vars[k]}` })));
  if (item.css) return el('div', { class: 'wallprev', style: `background:${item.css};background-size:${item.size}` });
  if (item.className && item.slot === 'frame') return el('div', { class: 'avatar ' + item.className }, 'A');
  if (item.className) return el('span', { class: item.className }, 'Your Name');
  if (item.text) return el('span', {}, item.text);
  if (item.kind) return el('span', {}, FX_ICON[item.kind] || '');
  return el('span', {}, item.emoji || '');
}

// ---- the "main character" card ------------------------------------------------------------------------------------
const NS = 'http://www.w3.org/2000/svg';
const svg = (tag, attrs = {}) => { const n = document.createElementNS(NS, tag); for (const [k, v] of Object.entries(attrs)) n.setAttribute(k, v); return n; };
const raf = (fn) => (typeof requestAnimationFrame === 'function' ? requestAnimationFrame(fn) : setTimeout(fn, 16));
const memory = { level: null, pct: 0 };   // what was drawn last time, so the bar and ring can glide to the new value instead of jumping

export function avatarNode(profile, look, size = 44) {
  return el('div', { class: 'avatar' + (look && look.frame ? ' ' + look.frame : ''), style: `width:${size}px;height:${size}px` },
    profile.avatar ? el('img', { src: profile.avatar, alt: '' }) : initialOf(profile.displayName));
}

function xpBar(lp) {
  const from = memory.level === lp.level ? memory.pct : 0;
  const fill = el('div', { class: 'fill', style: `width:${from}%` });
  raf(() => { fill.style.width = lp.pct + '%'; });
  return el('div', { class: 'bar xp' }, fill);
}

function ringNode(lp) {
  const R = 30, C = 2 * Math.PI * R, from = memory.level === lp.level ? memory.pct : 0;
  const fill = svg('circle', { class: 'ring-fill', cx: 34, cy: 34, r: R, 'stroke-dasharray': C.toFixed(2), 'stroke-dashoffset': (C * (1 - from / 100)).toFixed(2) });
  raf(() => { fill.setAttribute('stroke-dashoffset', (C * (1 - lp.pct / 100)).toFixed(2)); });
  const root = svg('svg', { class: 'ring', viewBox: '0 0 68 68', 'aria-hidden': 'true' });
  root.append(svg('circle', { class: 'ring-track', cx: 34, cy: 34, r: R }), fill);
  memory.level = lp.level; memory.pct = lp.pct;
  return root;
}

function identityNode(profile, look, lp, h) {
  const wrap = el('button', { class: 'avatarwrap', type: 'button', 'aria-label': 'Edit your profile', onclick: h.onEditProfile }, ringNode(lp), avatarNode(profile, look, 52), el('span', { class: 'lvlchip' }, String(lp.level)));
  return el('div', { class: 'idrow' }, wrap,
    el('div', { class: 'idtext' }, el('span', { class: (look && look.plate) || '' }, `${profile.displayName || 'Player'}${look && look.title ? ' ' + look.title : ''}`), look && look.badge ? ` ${look.badge}` : ''),
    el('div', { class: 'idright' }, `${(look && look.companion) || ''}${(look && look.trophy) || ''}`));
}

// Small celebrations. Decoration only, skipped entirely when motion is set to Off.
export function getMotion() {
  try { const v = window.localStorage.getItem('liferpg.motion'); if (v) return v; } catch { /* storage may be unavailable */ }
  return typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches ? 'off' : 'full';
}
export function setMotion(mode) {
  try { window.localStorage.setItem('liferpg.motion', mode); } catch { /* ignore */ }
  document.documentElement.dataset.motion = mode;
}
// Lite mode: 'on', 'off', or 'auto' (follows the startup safety net and the phone's memory). It only removes visual effects.
export function getLite() { try { return window.localStorage.getItem('liferpg.lite') || 'auto'; } catch { return 'auto'; } }
export function setLite(v) {
  try { if (v === 'auto') window.localStorage.removeItem('liferpg.lite'); else window.localStorage.setItem('liferpg.lite', v); } catch { /* ignore */ }
  const low = typeof navigator !== 'undefined' && navigator.deviceMemory && navigator.deviceMemory <= 2;
  document.documentElement.classList.toggle('lite', v === 'on' || (v === 'auto' && !!low));
}
export function floatGain(text) {
  try {
    if (document.documentElement.dataset.motion === 'off') return;
    const chip = el('div', { class: 'float-gain', 'aria-hidden': 'true' }, text);
    document.body.append(chip); setTimeout(() => chip.remove(), 1800);
  } catch { /* decoration only */ }
}
export function levelUpBanner(level) {
  try {
    const b = el('div', { class: 'levelup', role: 'status' }, el('b', {}, `Level ${level}`), el('span', {}, levelTitle(level)), el('em', {}, 'You earned this.'));
    document.body.append(b); setTimeout(() => b.remove(), 4600);
  } catch { /* decoration only */ }
}

export function renderStyle(s, h) {
  const root = $('#screen-style');
  const balance = goldBalance(s.currencyLedger);
  const owned = new Map(s.cosmeticOwnership.map((o) => [o.itemId, o]));
  const equippedBy = new Map(s.equippedCosmetics.filter((e) => e.itemId).map((e) => [e.slot, e.itemId]));
  const card = (item) => {
    const isOwned = owned.has(item.id), isOn = equippedBy.get(item.slot) === item.id, short = item.price - balance;
    return el('article', { class: 'quest' },
      el('div', { class: 'preview' }, previewNode(item)),
      el('h3', {}, item.name), el('p', {}, item.description),
      el('div', { class: 'badges' }, el('span', { class: 'badge' }, SLOTS[item.slot]),
        el('span', { class: 'badge xp' }, isOwned ? (isOn ? 'Equipped' : 'Owned') : `${item.price} Gold`)),
      isOwned
        ? el('button', { class: isOn ? '' : 'primary', onclick: () => (isOn ? h.onUnequip(item) : h.onEquip(item)) }, isOn ? 'Unequip' : 'Equip')
        : [el('button', { class: 'primary', disabled: short > 0, onclick: () => h.onBuy(item, balance) }, 'Buy'),
          short > 0 ? el('p', { class: 'sub' }, `You need ${short} more Gold.`) : null]);
  };
  root.replaceChildren(
    el('div', { class: 'goldhero' }, el('p', { class: 'amt' }, `${balance} Gold`),
      el('p', { class: 'sub' }, 'Cosmetics are purely visual. They never change your XP, Gold or progress, and what you buy is yours to keep.')),
    el('div', { class: 'chips' }, CATEGORIES.map((c) => el('button', { 'aria-pressed': String(h.category === c.id), onclick: () => h.onCategory(c.id) }, c.label))),
    ...itemsIn(h.category).map(card));
}

let appliedVars = [];
export function applyAppearance(look) {
  const root = document.documentElement, body = document.body;
  for (const k of appliedVars) root.style.removeProperty(k);
  appliedVars = [];
  if (look.themeVars) for (const [k, v] of Object.entries(look.themeVars)) { root.style.setProperty(k, v); appliedVars.push(k); }
  body.style.backgroundImage = look.wallpaper ? look.wallpaper.css : '';
  body.style.backgroundSize = look.wallpaper ? look.wallpaper.size : '';
  body.style.backgroundAttachment = look.wallpaper ? 'fixed' : '';
}

function chime() {
  const Ctx = globalThis.AudioContext || globalThis.webkitAudioContext;
  if (!Ctx) return;
  const ctx = new Ctx(), o = ctx.createOscillator(), g = ctx.createGain(), t = ctx.currentTime;
  o.type = 'sine'; o.frequency.value = 880;
  g.gain.setValueAtTime(0.0001, t); g.gain.exponentialRampToValueAtTime(0.15, t + 0.02); g.gain.exponentialRampToValueAtTime(0.0001, t + 0.5);
  o.connect(g); g.connect(ctx.destination); o.start(); o.stop(t + 0.55);
  setTimeout(() => ctx.close(), 800);
}
// Decoration only: any failure is swallowed so an effect can never break the app. Respects "reduce motion".
export function playEffect(kind) {
  try {
    if (kind === 'chime') return chime();
    if (typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches) return;
    const layer = el('div', { class: 'fx-layer', 'aria-hidden': 'true' }), n = kind === 'sparkle' ? 18 : 30;
    for (let i = 0; i < n; i++) {
      const bit = el('span', { class: kind === 'sparkle' ? 'fx-spark' : 'fx-bit' }, kind === 'sparkle' ? '\u2728' : '');
      if (kind === 'sparkle') { const a = (i / n) * Math.PI * 2; bit.style.setProperty('--dx', `${Math.cos(a) * 140}px`); bit.style.setProperty('--dy', `${Math.sin(a) * 140}px`); }
      else { bit.style.left = `${Math.random() * 100}%`; bit.style.background = CONFETTI[i % CONFETTI.length]; bit.style.animationDelay = `${Math.random() * 0.3}s`; }
      layer.append(bit);
    }
    document.body.append(layer);
    setTimeout(() => layer.remove(), 1800);
  } catch { /* decoration only */ }
}

// ---- Discipline and reminders (Profile) ------------------------------------------------------------------------
function disciplineNodes(s, h) {
  const st = settingsOf(s.profile), nowMs = s.now.getTime(), mode = s.profile.difficultyMode;
  const events = new Map((s.disciplineEvents || []).map((e) => [e.id, e]));
  const pens = s.penalties || [], active = pens.filter((p) => p.status === 'active'), pending = pens.filter((p) => p.status === 'pending');
  const alloc = allocateRecovery(pens, s.completions), balance = goldBalance(s.currencyLedger), fg = forgivenessAvailable(pens, st.intensity, nowMs), res = restrictionsAt(pens, nowMs);
  const when = (iso) => new Date(iso).toLocaleDateString([], { day: 'numeric', month: 'short' });
  const out = [el('h2', {}, 'Discipline'),
    el('div', { class: 'acct' },
      el('p', { class: 'sub' }, 'Optional. Discipline adds consequences for commitments you choose, like a deadline you set or abandoning a quest, always with a way to recover. It never reduces your XP or level, never creates Gold debt, and does nothing in Rest mode.'),
      el('p', {}, el('b', {}, st.enabled ? `Discipline is on (${INTENSITIES[st.intensity].label})` : 'Discipline is off'), st.enabled ? '' : '. Nothing here can affect you.'),
      el('div', { class: 'modes' }, Object.entries(INTENSITIES).map(([k, v]) => el('button', { 'aria-pressed': String(st.intensity === k), onclick: () => h.onIntensity(k) }, v.label))),
      ...Object.entries(INTENSITIES).map(([k, v]) => el('p', { class: 'sub' }, el('b', {}, `${v.label}${st.intensity === k ? ' (selected)' : ''}: `), v.blurb)),   // every level is explained before any is chosen
      el('p', { class: 'sub' }, 'In Gentle mode every consequence becomes recovery only. Switching modes never punishes or forgives anything that already happened.'),
      el('p', { class: 'sub' }, 'What can trigger it:'),
      el('div', { class: 'actions' },
        el('button', { class: 'sm', 'aria-pressed': String(st.triggers.deadlines), onclick: () => h.onTrigger('deadlines') }, `Deadlines I set: ${st.triggers.deadlines ? 'on' : 'off'}`),
        el('button', { class: 'sm', 'aria-pressed': String(st.triggers.abandon), onclick: () => h.onTrigger('abandon') }, `Abandoning a quest: ${st.triggers.abandon ? 'on' : 'off'}`)),
      el('div', { class: 'actions sep' }, act(st.enabled ? 'Turn Discipline off' : 'Turn Discipline on', h.onDisciplineToggle, st.enabled ? '' : 'primary')))];
  if (mode === 'rest') out.push(el('p', { class: 'sub' }, 'You are resting. Penalties are paused: nothing new is judged and nothing is applied. You can still look at everything here.'));
  if (res.challengeCooldownUntil) out.push(el('p', { class: 'sub' }, `Cooldown: you cannot start new challenges until ${new Date(res.challengeCooldownUntil).toLocaleString([], { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })}. Quests and recovery are never blocked.`));
  if (res.cosmeticOffUntil) out.push(el('p', { class: 'sub' }, `Cosmetic effects are paused until ${new Date(res.cosmeticOffUntil).toLocaleString([], { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })}. You keep everything you own.`));
  for (const p of pending) {
    const ev = events.get(p.eventId);
    out.push(el('div', { class: 'pen' }, el('h3', {}, ev ? `Notice: ${ev.questTitleSnapshot}` : 'Notice'), el('p', { class: 'sub' }, 'Waiting for you to read it. Nothing has been applied.'), act('Review', h.onReviewPenalty, 'primary')));
  }
  for (const p of active) {
    const ev = events.get(p.eventId), earned = alloc.get(p.id) ? alloc.get(p.id).earned : 0, need = pointsNeeded(p), cost = clearCost(p, earned);
    out.push(el('div', { class: 'pen' },
      el('h3', {}, ev ? ev.questTitleSnapshot : 'Penalty'),
      el('p', { class: 'sub' }, `${ev && ev.kind === 'abandoned' ? 'Abandoned' : 'Missed deadline'}. ${p.components.gold.applied ? `${p.components.gold.applied} Gold was deducted once. ` : ''}Clears by itself on ${when(p.expiresAt)}.`),
      el('p', {}, `Recovery: ${Math.min(earned, need)} of ${need} points`), bar(Math.round((100 * Math.min(earned, need)) / need), true),
      el('p', { class: 'sub' }, 'Any quests you finish count. A small quest is 1 point, standard 2, meaningful 3, major 4.'),
      el('div', { class: 'actions' },
        act(cost.cost ? `Clear with ${cost.cost} Gold` : 'Recovery complete', () => h.onClearGold(p, cost.cost), ''),
        act('Use forgiveness', () => h.onForgive(p), '')),
      cost.cost && balance < cost.cost ? el('p', { class: 'sub' }, `You need ${cost.cost - balance} more Gold to clear it this way.`) : null,
      !fg.available ? el('p', { class: 'sub' }, `Forgiveness was used recently. It is available again on ${when(fg.nextAt)}.`) : null));
  }
  if (active.length || pending.length) out.push(el('div', { class: 'actions' }, act('Add a recovery quest', h.onAddRecovery)));
  const old = pens.filter((p) => p.status === 'cleared' || p.status === 'expired');
  const excused = (s.disciplineEvents || []).filter((e) => e.outcome === 'excused_rest');
  if (old.length || excused.length) {
    out.push(el('details', { class: 'manage' }, el('summary', {}, `Earlier penalties and events (${old.length + excused.length})`),
      ...old.map((p) => { const ev = events.get(p.eventId); return el('p', { class: 'hist-line' }, `${ev ? ev.questTitleSnapshot : 'Penalty'}: ${p.status === 'expired' ? 'ended on its own' : { recovery: 'cleared by recovery', gold: 'cleared with Gold', forgiveness: 'forgiven', completed_late: 'cleared by finishing the quest' }[p.clearedBy] || 'cleared'} (${when(p.clearedAt)})`); }),
      ...excused.map((e) => el('p', { class: 'hist-line' }, `${e.questTitleSnapshot}: excused because you were resting (${when(e.occurredAt)})`))));
  }
  return out;
}

function reminderNodes(s, h) {
  const n = s.notifications || { supported: false, permission: 'default' };
  const status = !n.supported ? 'Notifications are not available in this browser, so reminders appear inside the app and in the calendar or alarm options.'
    : n.permission === 'granted' ? 'Notifications are on.' : n.permission === 'denied' ? 'Notifications are blocked. You can allow them in your browser settings for this site.' : 'Notifications are not enabled yet.';
  return [el('h2', {}, 'Reminders'),
    el('div', { class: 'acct' },
      el('p', {}, status),
      n.supported && n.permission === 'default' ? el('div', { class: 'actions' }, act('Allow notifications', h.onEnableNotifications, 'primary')) : null,
      el('p', { class: 'sub' }, 'Pick a reminder time when you create or edit a quest. Reminders appear while Life RPG is open or running in the background. For one that rings when the app is closed, use "Set phone alarm" (Android) or "Add to calendar" on the quest. Reminders stay quiet in Rest mode.'))];
}

// ---- Your profile (name and picture) and Appearance (motion) --------------------------------------------------
function profileCardNodes(s, h) {
  const p = s.profile;
  const input = el('input', { class: 'nameinput', value: p.displayName, maxlength: '40', 'aria-label': 'Your name', autocomplete: 'off' });
  const form = el('form', { class: 'profform', onsubmit: (e) => { e.preventDefault(); h.onSaveName(input.value); } },
    el('div', { class: 'idrow' }, avatarNode(p, s.look, 72), el('div', { class: 'idtext' }, el('label', { class: 'lab' }, 'Your name', input))),
    el('div', { class: 'actions' }, el('button', { class: 'sm primary', type: 'submit' }, 'Save name'), act('Change picture', h.onPickAvatar), p.avatar ? act('Remove picture', h.onRemoveAvatar) : null),
    el('p', { class: 'sub' }, 'Your picture is cropped to a square and shrunk on this device, then synced with your account. Tap your picture on Home to come back here.'));
  return [el('h2', {}, 'Your profile'), el('div', { class: 'acct' }, form),
    el('h2', {}, 'Appearance'),
    el('div', { class: 'acct' }, el('p', {}, 'Motion'),
      el('div', { class: 'modes' }, ['full', 'calm', 'off'].map((k) => el('button', { 'aria-pressed': String((s.motion || 'full') === k), onclick: () => h.onMotion(k) }, { full: 'Full', calm: 'Calm', off: 'Off' }[k]))),
      el('p', { class: 'sub' }, 'Full adds gentle animations as you progress. Calm keeps only soft fades. Off removes motion completely.'),
      el('p', {}, 'Lite mode'),
      el('div', { class: 'modes' }, ['auto', 'on', 'off'].map((k) => el('button', { 'aria-pressed': String((s.lite || 'auto') === k), onclick: () => h.onLite(k) }, { auto: 'Auto', on: 'On', off: 'Off' }[k]))),
      el('p', { class: 'sub' }, 'Lite mode removes blur, glow and animation so the app stays quick on older phones. Auto turns it on by itself if the app ever fails to finish starting.'))];
}
