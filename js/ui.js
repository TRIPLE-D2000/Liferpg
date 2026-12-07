// DOM rendering only. Text is always inserted as text nodes (no innerHTML).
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
  for (const s of ['home', 'rewards', 'profile']) $(`#screen-${s}`).hidden = s !== name;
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
  const mode = s.profile.difficultyMode;
  const lp = levelProgress(s.profile.totalXp);
  const attrName = Object.fromEntries(s.attributes.map((a) => [a.id, a.name]));
  const board = prepareBoard(s.quests, mode, { filter: h.filter, showAnyway: h.showAnyway, expanded: h.expanded });
  const wc = weeklyConsistency(s.completions, s.now, s.profile.weeklyTargetDays);
  const badges = (q) => el('div', { class: 'badges' },
    el('span', { class: 'badge' }, QUEST_TYPES[q.type]),
    el('span', { class: 'badge' }, attrName[q.attributeId] || q.attributeId),
    el('span', { class: 'badge xp' }, `+${q.xpReward} XP`));

  const card = ({ quest: q, collapsed }) => {
    if (collapsed) {
      return el('article', { class: 'quest soft' }, el('h3', {}, q.title),
        el('div', { class: 'badges' }, el('span', { class: 'badge' }, EFFORT_TIERS[q.effortTier].label)),
        act('Show quest', () => h.onExpand(q.id)));
    }
    const done = RECURRING.has(q.type) && s.completions.some((c) => c.questId === q.id && c.periodKey === periodKeyFor(q.type, s.now));
    return el('article', { class: 'quest' },
      el('h3', {}, q.title),
      q.finishCondition ? el('p', {}, q.finishCondition) : null,
      badges(q),
      el('button', { class: 'primary', disabled: done, onclick: () => h.onComplete(q) }, done ? (q.type === 'daily' ? 'Done today' : 'Done this week') : 'Complete'),
      el('div', { class: 'actions' },
        act('Edit', () => h.onEdit(q)), act('Pause', () => h.onStatus(q, 'pause')),
        act('Archive', () => h.onStatus(q, 'archive')), act('Delete quest', () => h.onDelete(q), 'danger')));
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

  // Optional sections are null when empty; filter them out (replaceChildren would print "null").
  root.replaceChildren(...[
    el('div', { class: 'hero' },
      el('p', { class: 'lvl' }, `Level ${lp.level}`),
      el('p', { class: 'sub' }, `${lp.into} of ${lp.span} XP to level ${lp.level + 1}. Total ${s.profile.totalXp} XP.`),
      bar(lp.pct),
      el('p', { class: 'sub' }, `${goldBalance(s.currencyLedger)} Gold`)),
    el('div', { class: 'week' },
      el('b', {}, `${wc.count} / ${wc.target} active days this week`),
      el('div', { class: 'dots' }, wc.days.map((d, i) => el('span', { class: 'dot' + (d.active ? ' on' : '') + (d.today ? ' today' : ''), title: d.key }, 'MTWTFSS'[i]))),
      bar(wc.pct, true),
      el('p', { class: 'sub' }, wc.message)),
    el('h2', {}, 'Attributes'),
    el('div', { class: 'attrs' }, s.attributes.map((a) => {
      const ap = levelProgress(a.totalXp);
      return el('div', { class: 'attr' }, el('b', {}, a.name), el('span', {}, `${a.totalXp} XP`), bar(ap.pct, true));
    })),
    el('h2', {}, `Quest board${mode === 'normal' ? '' : ' (' + MODE_LABEL(mode) + ' mode)'}`),
    el('div', { class: 'chips' }, [['all', 'All'], ...Object.entries(QUEST_TYPES)].map(([k, t]) =>
      el('button', { 'aria-pressed': String(h.filter === k), onclick: () => h.onFilter(k) }, t))),
    ...boardNodes,
    el('button', { class: 'primary new', onclick: h.onNew }, 'New quest'),
    list('Paused quests', withStatus('paused'), (q) => [act('Resume', () => h.onStatus(q, 'resume')), act('Archive', () => h.onStatus(q, 'archive')), del(q)]),
    list('Completed quests', withStatus('completed'), (q) => [act('Archive', () => h.onStatus(q, 'archive')), del(q)]),
    list('Archived quests', withStatus('archived'), (q) => [act('Restore', () => h.onStatus(q, 'restore')), del(q)]),
  ].filter(Boolean));
}

export function renderProfile(s, h) {
  const root = $('#screen-profile');
  const attrName = Object.fromEntries(s.attributes.map((a) => [a.id, a.name]));
  const history = [...s.completions].sort((a, b) => b.completedAt.localeCompare(a.completedAt));
  root.replaceChildren(
    ...accountNodes(s.account, h, s.sync),
    el('h2', {}, 'Mode'),
    el('div', { class: 'modes' }, MODES.map((m) =>
      el('button', { 'aria-pressed': String(s.profile.difficultyMode === m), onclick: () => h.onMode(m) }, MODE_LABEL(m)))),
    el('p', { class: 'sub' }, 'Normal shows everything. Gentle puts small tasks first. Rest hides the board and pauses Gold.'),
    el('h2', {}, 'Weekly target'),
    el('select', { class: 'inline', 'aria-label': 'Active days per week', onchange: (e) => h.onTarget(Number(e.target.value)) },
      [1, 2, 3, 4, 5, 6, 7].map((n) => el('option', { value: String(n), selected: n === s.profile.weeklyTargetDays }, `${n} active ${n === 1 ? 'day' : 'days'} per week`))),
    el('h2', {}, 'Data backup'),
    el('div', { class: 'data-actions' },
      el('button', { onclick: h.onExport }, 'Export JSON'),
      el('button', { onclick: h.onImport }, 'Import JSON')),
    ...staleBackupNodes(s.sync, h),
    ...resetNodes(h),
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
    const label = (o) => (o.type.startsWith('settings') ? 'Your settings' : `"${(o.payload && o.payload.title) || 'An item'}"`);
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

function resetNodes(h) {
  return [
    el('h2', {}, 'Account management'),
    el('div', { class: 'acct danger-zone' },
      el('p', {}, el('b', {}, 'Reset Account')),
      el('p', { class: 'sub' }, 'Erases your Life RPG progress and starts fresh. Your login stays, so you will not need to register again. This is different from signing out, and it does not delete your account.'),
      el('div', { class: 'actions' }, act('Reset Account...', h.onResetAccount, 'danger'))),
  ];
}

export function configureResetDialog({ signedIn }) {
  const f = $('#reset-form');
  f.reset();
  $('#reset-step1').hidden = false; $('#reset-step2').hidden = true;
  $('#reset-scope').textContent = signedIn ? 'on this device and in your cloud account' : 'on this device';
  $('#reset-login-note').textContent = signedIn
    ? 'Your login stays. Your other devices are cleared too the next time they sync, and can never bring old progress back. This cannot be undone.'
    : 'This cannot be undone.';
  $('#reset-backup-note').textContent = '';
  setResetMessage('');
  $('#reset-confirm').disabled = true;
}

export function showResetStep2() { $('#reset-step1').hidden = true; $('#reset-step2').hidden = false; $('#reset-form').elements.confirm.focus(); }
export function setResetMessage(text, isError = false) { const p = $('#reset-msg'); p.textContent = text; p.className = isError ? 'err' : ''; }
export function setResetBackupNote(text) { $('#reset-backup-note').textContent = text; }
