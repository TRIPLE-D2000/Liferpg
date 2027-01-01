// State coordination and event wiring.
import { openDatabase, getState, setProfileDetails, setDiscipline, abandonQuest, evaluateDiscipline, acknowledgePenalty, clearPenaltyWithGold, forgivePenalty, markReminder, purchaseCosmetic, equipCosmetic, createQuest, updateQuest, changeQuestStatus, deleteQuest, completeQuest, setDifficultyMode, setWeeklyTarget, exportData, importData, createReward, updateReward, setRewardActive, redeemReward, refundRedemption, DuplicateCompletionError } from './db.js';
import { levelFromXp, localDayKey, goldAwardFor, goldBalance } from './gameLogic.js';
import { settingsOf, INTENSITIES, DEADLINE_TYPES, planFor, countRepeats, describePenalty, restrictionsAt } from './discipline.js';
import { dueReminders, nextOccurrenceMs, alarmIntentUrl, icsFor, SNOOZE_MS } from './reminders.js';
import { createAuth } from './auth.js';
import { createSync, describeLink, ResetError } from './sync.js';
import { createCloud } from './cloudDb.js';
import { appearanceFor } from './cosmetics.js';
import { processAvatar } from './profile.js';
import * as ui from './ui.js';

let db;
// SEAM: tests may provide a fake Supabase loader; in production this is always undefined.
const auth = createAuth({ load: globalThis.__LIFE_RPG_SUPABASE_LOADER__ || undefined, redirectTo: location.origin + location.pathname });
let authMode = 'signin', authBusy = false;
let sync = null, setupBusy = false, setupDeclined = false, resetBusy = false;
const syncUi = { status: 'signed_out', detail: '', attention: null };
const inFlight = new Set();
const store = { get(k) { try { return window.localStorage.getItem(k); } catch { return null; } }, set(k, v) { try { window.localStorage.setItem(k, v); } catch { /* storage may be unavailable */ } } };
const state = { styleCategory: 'wallpapers', look: null, screen: 'home', filter: 'all', showAnyway: false, expanded: new Set(), editId: null, editRewardId: null, data: null };
const $ = (id) => document.getElementById(id);

async function reload() {   // re-read local data and redraw (used after sync brings changes in)
  state.data = await getState(db);
  ui.setAttributeOptions(state.data.attributes);
  render();
}
async function refresh() {  // after a local change: redraw, then let the sync engine and the Discipline/reminder check pick it up
  await reload();
  if (sync) sync.onLocalChange();
  tick();
}
function render() {
  const restr = restrictionsAt(state.data.penalties, Date.now());   // a temporary Discipline restriction can pause cosmetic effects (nothing is lost)
  const look = appearanceFor(state.data.equippedCosmetics, state.data.cosmeticOwnership.map((o) => o.itemId), { effectsOff: !!restr.cosmeticOffUntil });
  state.look = look; ui.applyAppearance(look);
  const s = { ...state.data, now: new Date(), account: auth.getState(), sync: syncUi, look, notifications: notifState(), motion: ui.getMotion(), lite: ui.getLite() };
  ui.renderSyncPill(syncUi.status, auth.getState().status);
  ui.renderHome(s, { filter: state.filter, showAnyway: state.showAnyway, expanded: state.expanded,
    onFilter, onComplete, onNew, onEdit, onStatus, onDelete, onExpand, onToggleRest, onAbandon, onCalendar, onAlarm, onReviewPenalty, isAndroid, onEditProfile, onDismissWelcome, welcomeDay: store.get('liferpg.welcomeDay') });
  ui.renderStyle(s, { category: state.styleCategory, onCategory, onBuy, onEquip, onUnequip });
  ui.renderRewards(s, { onNewReward, onEditReward, onArchiveReward, onRestoreReward, onRedeem, onRefund });
  const typing = document.activeElement && document.activeElement.classList && document.activeElement.classList.contains('nameinput');   // never wipe a name being typed
  if (!typing) ui.renderProfile(s, { onMode, onTarget, onExport, onImport, onSignOut, onOpenAuth, onSyncNow, onSetupSync, onResolve, onRetryFailed, onDismissNotice, onResetAccount, onDownloadStaleBackup, onDiscardStaleBackup,
    onIntensity, onTrigger, onDisciplineToggle, onReviewPenalty, onClearGold, onForgive, onAddRecovery, onEnableNotifications, onSaveName, onPickAvatar, onRemoveAvatar, onMotion, onLite });
  ui.showScreen(state.screen);
}
const guard = (fn) => async (...a) => { try { await fn(...a); } catch (e) { ui.toast(e.message || 'Something went wrong.', true); } };

function onFilter(f) { state.filter = f; render(); }
function onExpand(id) { state.expanded.add(id); render(); }
function onToggleRest() { state.showAnyway = !state.showAnyway; render(); }

const onComplete = guard(async (q) => {
  if (inFlight.has(q.id)) return; // the database also blocks duplicates; this just avoids a pointless second request
  const gold = goldAwardFor(q, state.data.profile.difficultyMode);
  if (!(await ui.confirmDialog('Complete this quest?', `"${q.title}" will award ${q.xpReward} XP${gold ? ` and ${gold} Gold` : ''}.`, 'Complete'))) return;
  inFlight.add(q.id);
  const before = levelFromXp(state.data.profile.totalXp);
  let done;
  try { done = await completeQuest(db, q.id); }
  catch (e) { if (e instanceof DuplicateCompletionError) { ui.toast('Already completed for this period.'); await refresh(); return; } throw e; }
  finally { inFlight.delete(q.id); }
  await refresh();
  const after = levelFromXp(state.data.profile.totalXp);
  const earned = `+${done.xpAwarded} XP${done.goldAwarded ? `, +${done.goldAwarded} Gold` : ''}`;
  ui.toast(after > before ? `Level up! You reached level ${after}. ${earned}` : `${earned} earned.`);
  ui.floatGain(`+${done.xpAwarded} XP${done.goldAwarded ? `   +${done.goldAwarded} Gold` : ''}`);
  if (after > before) ui.levelUpBanner(after);
  const look = state.look;   // optional cosmetic effects (visual only)
  if (look) { if (look.fx.complete) ui.playEffect(look.fx.complete); if (after > before && look.fx.levelup) ui.playEffect(look.fx.levelup); if (look.fx.sound) ui.playEffect(look.fx.sound); }
});

function openQuestDialog(q) {
  const d = $('quest-dialog'), f = $('quest-form');
  state.editId = q ? q.id : null;
  f.reset();
  if (q) {
    f.elements.deadlineAt.value = toLocalInput(q.deadlineAt);
    const r = q.reminder;
    f.elements.reminderOnce.value = r && r.kind === 'once' ? toLocalInput(r.at) : ''; f.elements.reminderTime.value = r && r.time ? r.time : ''; f.elements.reminderDay.value = r && r.kind === 'weekly' ? String(r.day) : '';
    f.elements.title.value = q.title; f.elements.finishCondition.value = q.finishCondition || ''; f.elements.type.value = q.type;
    f.elements.attributeId.value = q.attributeId; f.elements.effortTier.value = q.effortTier; f.elements.isGoldEligible.checked = q.isGoldEligible !== false;
  }
  syncQuestFields();
  $('quest-dialog-title').textContent = q ? 'Edit quest' : 'New quest';
  $('quest-submit').textContent = q ? 'Save changes' : 'Create quest';
  d.returnValue = '';
  d.showModal();
}
// Shows the deadline and reminder inputs that fit the chosen quest type (and only deadlines while Discipline is on).
function syncQuestFields() {
  const f = $('quest-form').elements, type = f.type.value, editing = state.editId ? state.data.quests.find((x) => x.id === state.editId) : null;
  const canDeadline = settingsOf(state.data.profile).enabled && DEADLINE_TYPES.includes(type);
  const passed = !!(editing && editing.deadlineAt && Date.parse(editing.deadlineAt) <= Date.now());
  $('deadline-row').hidden = !canDeadline; f.deadlineAt.disabled = passed;
  $('deadline-note').hidden = !canDeadline;
  $('deadline-note').textContent = passed ? 'This deadline has already passed, so it cannot be changed.' : 'A deadline is a commitment you choose. If it passes unfinished, Discipline applies your chosen consequence, after you have read a notice. A reminder has no consequence.';
  $('rem-once-row').hidden = !DEADLINE_TYPES.includes(type);   // one-off reminders for Main, Milestone and Side quests
  $('rem-time-row').hidden = type !== 'daily' && type !== 'weekly';
  $('rem-day-row').hidden = type !== 'weekly';
}
const pad2 = (n) => String(n).padStart(2, '0');
const toLocalInput = (iso) => { if (!iso) return ''; const d = new Date(iso); return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}T${pad2(d.getHours())}:${pad2(d.getMinutes())}`; };
function readReminder(el, type) {
  if (DEADLINE_TYPES.includes(type)) return el.reminderOnce.value ? { kind: 'once', at: new Date(el.reminderOnce.value).toISOString() } : null;
  if (type === 'daily') return el.reminderTime.value ? { kind: 'daily', time: el.reminderTime.value } : null;
  const day = el.reminderDay.value, time = el.reminderTime.value;
  if (!day && !time) return null;
  if (day === '' || !time) throw new Error('Pick both a day and a time for the weekly reminder, or clear both.');
  return { kind: 'weekly', day: Number(day), time };
}
const sameReminder = (a, b) => (!a && !b) || (!!a && !!b && a.kind === b.kind && (a.kind === 'once' ? toLocalInput(a.at) === toLocalInput(b.at) : a.time === b.time && a.day === b.day));
const isAndroid = /Android/i.test((typeof navigator !== 'undefined' && navigator.userAgent) || '');
const onNew = () => openQuestDialog(null);
const onEdit = (q) => openQuestDialog(q);

const STATUS_TOAST = { pause: 'Quest paused.', resume: 'Quest resumed.', archive: 'Quest archived.', restore: 'Quest restored.' };
const onStatus = guard(async (q, action) => {
  if (action === 'pause' || action === 'archive') await evaluateDiscipline(db);   // a deadline that already passed is recorded first, so setting a quest aside is never a way around it
  await changeQuestStatus(db, q.id, action);
  await refresh();
  ui.toast(STATUS_TOAST[action]);
});

const onDelete = guard(async (q) => {
  const ok = await ui.confirmDialog('Delete this quest permanently?',
    `"${q.title}" will be permanently removed from your quests. Your completion history, XP and Gold records are kept. This cannot be undone.`, 'Delete quest');
  if (!ok) return;
  await deleteQuest(db, q.id);
  state.expanded.delete(q.id);
  await refresh();
  ui.toast('Quest deleted. Your history is kept.');
});

// ---- Discipline (optional, always explained first) ---------------------------------------------------------------
const settingsNow = () => settingsOf(state.data.profile);
const onIntensity = guard(async (k) => { await setDiscipline(db, { intensity: k }); await refresh(); });
const onTrigger = guard(async (key) => { await setDiscipline(db, { triggers: { [key]: !settingsNow().triggers[key] } }); await refresh(); });
const onDisciplineToggle = guard(async () => {
  const st = settingsNow();
  if (!st.enabled) {
    if (!(await ui.confirmDialog('Turn on Discipline?', `${INTENSITIES[st.intensity].label}: ${INTENSITIES[st.intensity].blurb}\n\nIt only applies to deadlines you set from now on, and every consequence is shown to you before it happens. Nothing from the past is judged. You can turn it off any time.`, 'Turn on'))) return;
    await setDiscipline(db, { enabled: true }); ui.toast('Discipline is on.');
  } else {
    if (!(await ui.confirmDialog('Turn off Discipline?', 'No new penalties will be created. Penalties you already have stay until you recover, and your history is kept.', 'Turn off'))) return;
    await setDiscipline(db, { enabled: false }); ui.toast('Discipline is off.');
  }
  await refresh();
});
const onReviewPenalty = guard(async () => {
  await evaluateDiscipline(db); await reload();
  const pen = state.data.penalties.filter((p) => p.status === 'pending').sort((a, b) => a.createdAt.localeCompare(b.createdAt))[0];
  if (!pen) { ui.toast('Nothing to review.'); return; }
  const ev = state.data.disciplineEvents.find((e) => e.id === pen.eventId);
  const plan = planFor({ intensity: ev.intensity, mode: ev.mode, effortTier: ev.effortTier, repeats: countRepeats(state.data.disciplineEvents, ev.occurredAt) });
  const d = describePenalty({ ...pen, plan }, ev, goldBalance(state.data.currencyLedger));
  const resting = state.data.profile.difficultyMode === 'rest';
  const body = [d.trigger, d.why, 'What will happen:\n- ' + d.will.join('\n- '), 'How to recover: ' + d.recover,
    resting ? 'You are resting, so nothing can be applied right now. Come back to this when you are ready.' : 'Nothing happens until you choose to continue.'].join('\n\n');
  const choice = await ui.choiceDialog(d.title, body, resting ? [{ id: 'close', label: 'Close' }] : [{ id: 'ack', label: 'I understand, continue', primary: true }, { id: 'later', label: 'Review later' }]);
  if (choice !== 'ack') return;
  await acknowledgePenalty(db, pen.id);
  await refresh();
  ui.toast('Applied. You can recover from Profile, Discipline.');
});
const onClearGold = guard(async (p, cost) => {
  if (!cost) { await evaluateDiscipline(db); await refresh(); return; }
  const bal = goldBalance(state.data.currencyLedger);
  if (!(await ui.confirmDialog('Clear this penalty with Gold?', `It costs ${cost} Gold. You have ${bal} Gold, leaving ${bal - cost}. Your recovery progress is replaced by this payment.`, 'Pay and clear'))) return;
  await clearPenaltyWithGold(db, p.id); await refresh(); ui.toast('Penalty cleared.');
});
const onForgive = guard(async (p) => {
  if (!(await ui.confirmDialog('Use forgiveness?', 'The penalty is dismissed. Your history stays exactly as it is, and Gold already deducted is not refunded. Forgiveness can only be used now and then.', 'Forgive'))) return;
  try { await forgivePenalty(db, p.id); }
  catch (e) { if (e.name === 'ForgivenessUnavailableError') { ui.toast(`Forgiveness is available again on ${new Date(e.nextAt).toLocaleDateString()}.`, true); return; } throw e; }
  await refresh(); ui.toast('Penalty forgiven.');
});
const onAddRecovery = guard(async () => {
  await createQuest(db, { title: 'Recovery: one small step', type: 'side', effortTier: 'small', attributeId: 'order', isRecovery: true });
  await refresh(); ui.toast('Added a small recovery quest. Any quest you finish counts too.');
});
const onAbandon = guard(async (q) => {
  await evaluateDiscipline(db);
  const st = settingsNow(), mode = state.data.profile.difficultyMode;
  const live = st.enabled && st.triggers.abandon && q.deadlineAt && q.deadlineConsent && !q.deadlineExcused && Date.parse(q.deadlineAt) > Date.now();
  let msg;
  if (!live) msg = `"${q.title}" will be abandoned. No penalty applies because it has no live deadline that you set.`;
  else if (mode === 'rest') msg = `"${q.title}" will be abandoned. You are resting, so no penalty applies.`;
  else {
    const plan = planFor({ intensity: st.intensity, mode, effortTier: q.effortTier, repeats: countRepeats(state.data.disciplineEvents, new Date().toISOString()) });
    msg = `"${q.title}" has a deadline you set, so abandoning it breaks that commitment. You will read a notice first. Then: ${plan.gold ? `${plan.gold} Gold is deducted once (never below zero), and ` : ''}you earn ${plan.points} recovery points.`;
  }
  if (!(await ui.confirmDialog('Abandon this quest?', msg, 'Abandon'))) return;
  const r = await abandonQuest(db, q.id);
  await refresh();
  ui.toast(r.penalty ? 'Quest abandoned. A notice is waiting for you to review.' : 'Quest abandoned.');
});

// ---- Reminders: notification while the app is open or in the background; alarm and calendar for when it is closed ----
let swReg = null, ticking = false, reminderDialogOpen = false;
const notifState = () => ({ supported: typeof Notification !== 'undefined', permission: typeof Notification !== 'undefined' ? Notification.permission : 'denied' });
const onEnableNotifications = guard(async () => { if (typeof Notification === 'undefined') return; await Notification.requestPermission(); render(); });
async function systemNotify(title, body, tag) {
  try {
    if (typeof Notification === 'undefined' || Notification.permission !== 'granted') return;
    const reg = swReg || (navigator.serviceWorker && await navigator.serviceWorker.getRegistration());
    if (reg && reg.showNotification) await reg.showNotification(title, { body, tag, data: { url: location.href } });   // Android requires the service worker route
    else new Notification(title, { body, tag });
  } catch { /* a notification is a courtesy: never let it break the app */ }
}
const onCalendar = guard(async (q) => {
  const ics = icsFor(q, Date.now());
  if (!ics) { ui.toast('That reminder time has already passed.', true); return; }
  downloadText(ics, `${q.title.replace(/[^a-z0-9]+/gi, '-').slice(0, 40) || 'reminder'}.ics`, 'text/calendar');
  ui.toast('Open the file to add it to your calendar with an alert.');
});
const onAlarm = guard(async (q) => {
  const next = nextOccurrenceMs(q.reminder, Date.now());
  if (next === null) { ui.toast('That reminder time has already passed.', true); return; }
  const d = new Date(next);
  ui.toast(`Opening your Clock app. If nothing opens, set an alarm for ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')} yourself, or use Add to calendar.`);
  location.href = alarmIntentUrl({ hour: d.getHours(), minute: d.getMinutes(), label: q.title });
});
async function promptReminder(rem) {
  if (reminderDialogOpen || (typeof document !== 'undefined' && document.hidden) || document.querySelector('dialog[open]')) return;
  reminderDialogOpen = true;
  try {
    const choice = await ui.choiceDialog('Reminder', `Time for: ${rem.title}`, [{ id: 'open', label: 'Open my quests', primary: true }, { id: 'snooze', label: 'Snooze 10 minutes' }, { id: 'dismiss', label: 'Dismiss' }]);
    if (choice === 'snooze') await markReminder(db, rem.questId, { snoozedUntil: new Date(Date.now() + SNOOZE_MS).toISOString() });
    if (choice === 'open') { state.screen = 'home'; render(); }
  } finally { reminderDialogOpen = false; }
}
async function checkReminders() {
  const s = await getState(db);
  const due = dueReminders({ quests: s.quests, completions: s.completions, nowMs: Date.now(), mode: s.profile.difficultyMode });
  for (const d of due) {
    await markReminder(db, d.questId, { lastFiredAt: new Date(d.occurrenceMs).toISOString(), snoozedUntil: null });
    if (d.action === 'fire') { ui.toast(`Reminder: ${d.title}`); systemNotify('Life RPG reminder', d.title, 'rem-' + d.questId); promptReminder(d); }
  }
  return due.length;
}
// Runs every 30 seconds, when the app regains focus, and after changes: missed deadlines, recovery, expiry, reminders.
function tick() {
  if (!db || ticking) return;
  ticking = true;
  (async () => {
    const r = await evaluateDiscipline(db);
    const reminded = await checkReminders();
    if (r.created.length || r.excused.length || r.settled.length || reminded) await reload();
    if (r.created.length && state.data.profile.difficultyMode !== 'rest') ui.toast('You have a discipline notice to review. Nothing happens until you read it.');
  })().catch(() => { /* the app keeps working; the next tick tries again */ }).finally(() => { ticking = false; });
}

// ---- Profile, welcome and motion
const onSaveName = guard(async (name) => {
  if (document.activeElement && document.activeElement.blur) document.activeElement.blur();
  await setProfileDetails(db, { displayName: name });
  await refresh(); ui.toast('Name saved.');
});
const onPickAvatar = () => $('avatar-file').click();
const onRemoveAvatar = guard(async () => { await setProfileDetails(db, { avatar: null }); await refresh(); ui.toast('Picture removed.'); });
const onMotion = (m) => { ui.setMotion(m); render(); };
const onLite = (v) => { ui.setLite(v); render(); ui.toast(v === 'on' ? 'Lite mode is on.' : v === 'off' ? 'Lite mode is off.' : 'Lite mode is automatic.'); };
const onDismissWelcome = () => { store.set('liferpg.welcomeDay', localDayKey()); render(); };
const onEditProfile = () => { state.screen = 'profile'; render(); setTimeout(() => { const i = document.querySelector('.nameinput'); if (i) i.focus(); }, 50); };

// ---- Style (cosmetics)
function onCategory(c) { state.styleCategory = c; render(); }
const onBuy = guard(async (item, balance) => {
  if (!(await ui.confirmDialog(`Buy ${item.name}?`, `${item.name} costs ${item.price} Gold. You have ${balance} Gold, leaving ${balance - item.price}. It is yours permanently.`, 'Buy'))) return;
  const key = 'buy:' + item.id;
  if (inFlight.has(key)) return;
  inFlight.add(key);
  try { await purchaseCosmetic(db, item.id); }
  catch (e) { await refresh(); throw e; }   // show the database's answer, then resync the screen
  finally { inFlight.delete(key); }
  await refresh();
  ui.toast(`${item.name} is yours. Equip it any time.`);
});
const onEquip = guard(async (item) => { await equipCosmetic(db, item.slot, item.id); await refresh(); });
const onUnequip = guard(async (item) => { await equipCosmetic(db, item.slot, null); await refresh(); });

// ---- Cloud sync (optional: gameplay never depends on it)
const onSyncNow = () => { if (sync) sync.run(); };
const onRetryFailed = guard(async () => { await sync.retryFailed(); });
const onResolve = guard(async (seq, choice) => { await sync.resolveConflict(seq, choice); ui.toast(choice === 'mine' ? 'Kept this device\'s version.' : 'Using the cloud version.'); });
const onDismissNotice = guard(async (id) => { await sync.dismissNotice(id); syncUi.attention = await sync.attention(); render(); });
const onSetupSync = () => { setupDeclined = false; startSetup(); };

function downloadText(text, filename, mime = 'application/json') {
  const a = Object.assign(document.createElement('a'), { href: URL.createObjectURL(new Blob([text], { type: mime })), download: filename });
  a.click();
  URL.revokeObjectURL(a.href);
}

// First sign-in on this device: the player decides what happens; nothing is uploaded or replaced silently.
async function startSetup() {
  if (setupBusy || !sync) return;
  setupBusy = true;
  try {
    const info = await sync.inspectLink();
    const d = describeLink(info);
    if (d.kind === 'empty') { await sync.link('start', info); await sync.run(); return; }
    const choice = await ui.choiceDialog(d.title, d.body, d.options);
    if (!choice || choice === 'later') { setupDeclined = true; return; }
    if (choice === 'cancel') { await auth.signOut(); return; }
    const r = await sync.link(choice, info);
    if (r.backupJson) { downloadText(r.backupJson, `life-rpg-backup-before-restore-${localDayKey()}.json`); ui.toast('Your previous save was downloaded as a backup.'); }
    await reload();
    await sync.run();
  } catch (e) {
    setupDeclined = true;
    ui.toast(e && e.code === 'offline' ? 'Could not reach the cloud. Try again when you are online.' : (e.message || 'Could not set up sync.'), true);
  } finally { setupBusy = false; }
}

// ---- Reset Account (two-step confirmation)
function onResetAccount() {
  ui.configureResetDialog({ signedIn: auth.getState().status === 'signed_in' });
  $('reset-dialog').showModal();
}
const onDownloadStaleBackup = guard(async () => {
  const att = await sync.attention();
  if (att.staleBackup) downloadText(att.staleBackup.json, `life-rpg-backup-before-reset-${localDayKey()}.json`);
});
const onDiscardStaleBackup = guard(async () => {
  if (!(await ui.confirmDialog('Discard this backup?', 'It will be permanently removed from this device. Download it first if you might want it.', 'Discard'))) return;
  await sync.discardStaleBackup();
  syncUi.attention = await sync.attention();
  render();
});
async function submitReset(e) {
  e.preventDefault();
  const typed = $('reset-form').elements.confirm.value;
  if (resetBusy || typed !== 'RESET') return;
  resetBusy = true; $('reset-confirm').disabled = true; ui.setResetMessage('Resetting...');
  try {
    const r = await sync.resetAccount({ confirmation: typed });
    if (r.status === 'stale') {
      ui.setResetMessage('Your account changed on another device since this device last synced, so nothing was reset. Let it sync, check your progress, then try again.', true);
      sync.run();
      return;
    }
    $('reset-dialog').close();
    state.screen = 'home'; state.filter = 'all'; state.showAnyway = false; state.expanded = new Set();
    await reload();
    ui.toast('Your account was reset. Fresh start!');
    sync.run();
  } catch (err) {
    ui.setResetMessage(err.message || 'Could not reset.', true);
    if (err instanceof ResetError && err.code === 'local_cleanup') sync.completePendingReset().then(reload).catch(() => {});
  } finally { resetBusy = false; $('reset-confirm').disabled = $('reset-form').elements.confirm.value !== 'RESET'; }
}

// ---- Account (optional: gameplay never depends on it)
function onOpenAuth(mode) {
  authMode = mode;
  ui.configureAuthDialog(mode, onOpenAuth);
  const d = $('auth-dialog');
  if (!d.hasAttribute('open')) d.showModal();
}
const closeAuth = () => { $('auth-form').reset(); $('auth-dialog').close(); };

const onSignOut = guard(async () => {
  if (!(await ui.confirmDialog('Sign out?', 'Your progress stays on this device. You can sign in again any time.', 'Sign out'))) return;
  await auth.signOut();
  ui.toast('Signed out. Your progress is still on this device.');
});

async function submitAuth(e) {
  e.preventDefault();
  if (authBusy) return;
  authBusy = true;
  const btn = $('auth-submit'); btn.disabled = true;
  ui.setAuthMessage('');
  const f = $('auth-form').elements;
  try {
    if (authMode === 'signin') { await auth.signIn(f.email.value, f.password.value); closeAuth(); ui.toast('Signed in.'); }
    else if (authMode === 'signup') {
      const r = await auth.signUp(f.email.value, f.password.value);
      if (r.status === 'confirm_email') ui.setAuthMessage('Check your email to confirm your account, then sign in.');
      else { closeAuth(); ui.toast('Account created. You are signed in.'); }
    } else if (authMode === 'forgot') {
      await auth.requestPasswordReset(f.email.value);
      ui.setAuthMessage('If an account exists for that email, a reset link is on its way.');
    } else if (authMode === 'newpassword') { await auth.updatePassword(f.password.value); closeAuth(); ui.toast('Password updated.'); }
  } catch (err) { ui.setAuthMessage(err.message || 'Something went wrong.', true); }
  finally { authBusy = false; btn.disabled = false; }
}

// ---- Rewards
const newRequestId = () => (crypto.randomUUID ? crypto.randomUUID() : Date.now().toString(36) + Math.random().toString(36).slice(2));

function openRewardDialog(r) {
  const d = $('reward-dialog'), f = $('reward-form');
  state.editRewardId = r ? r.id : null;
  f.reset();
  if (r) { f.elements.title.value = r.title; f.elements.description.value = r.description || ''; f.elements.goldCost.value = String(r.goldCost); }
  $('reward-dialog-title').textContent = r ? 'Edit reward' : 'New reward';
  $('reward-submit').textContent = r ? 'Save changes' : 'Create reward';
  d.returnValue = '';
  d.showModal();
}
const onNewReward = () => openRewardDialog(null);
const onEditReward = (r) => openRewardDialog(r);

const onArchiveReward = guard(async (r) => { await setRewardActive(db, r.id, false); await refresh(); ui.toast('Reward archived. Past redemptions are kept.'); });
const onRestoreReward = guard(async (r) => { await setRewardActive(db, r.id, true); await refresh(); ui.toast('Reward restored.'); });

const onRedeem = guard(async (r, balance) => {
  const key = 'redeem:' + r.id;
  if (inFlight.has(key)) return;
  const ok = await ui.confirmDialog('Redeem this reward?', `"${r.title}" costs ${r.goldCost} Gold. You have ${balance} Gold, leaving ${balance - r.goldCost}.`, 'Redeem');
  if (!ok) return;
  inFlight.add(key);
  try { await redeemReward(db, r.id, { requestId: newRequestId() }); }
  catch (e) { await refresh(); throw e; } // the database re-checks everything; show its answer and resync the screen
  finally { inFlight.delete(key); }
  await refresh();
  ui.toast(`Redeemed "${r.title}". Enjoy it.`);
});

const onRefund = guard(async (redemptionId, title, gold) => {
  const ok = await ui.confirmDialog('Refund this redemption?', `You will get ${gold} Gold back for "${title}". The original purchase stays in your history.`, 'Refund');
  if (!ok) return;
  try { await refundRedemption(db, redemptionId); }
  catch (e) { await refresh(); throw e; }
  await refresh();
  ui.toast(`Refunded ${gold} Gold.`);
});

const onMode = guard(async (m) => { await setDifficultyMode(db, m); state.showAnyway = false; await refresh(); });
const onTarget = guard(async (n) => { await setWeeklyTarget(db, n); await refresh(); ui.toast('Weekly target updated.'); });

const onExport = guard(async () => {
  const blob = new Blob([JSON.stringify(await exportData(db), null, 2)], { type: 'application/json' });
  const a = Object.assign(document.createElement('a'), { href: URL.createObjectURL(blob), download: `life-rpg-backup-${localDayKey()}.json` });
  a.click();
  URL.revokeObjectURL(a.href);
  ui.toast('Backup exported.');
});

const onImport = () => $('import-file').click();

async function init() {
  ui.setMotion(ui.getMotion());
  ui.fillQuestForm();
  document.querySelectorAll('.tabs button').forEach((b) => b.addEventListener('click', () => { state.screen = b.dataset.screen; render(); }));

  $('quest-dialog').addEventListener('close', guard(async (e) => {
    if (e.target.returnValue !== 'ok') return;
    const f = $('quest-form');
    const fields = { title: f.elements.title.value, finishCondition: f.elements.finishCondition.value, type: f.elements.type.value, attributeId: f.elements.attributeId.value,
      effortTier: f.elements.effortTier.value, isGoldEligible: f.elements.isGoldEligible.checked };
    const existing = state.editId ? state.data.quests.find((x) => x.id === state.editId) : null;
    if (!$('deadline-row').hidden && !f.elements.deadlineAt.disabled && (!existing || toLocalInput(existing.deadlineAt) !== f.elements.deadlineAt.value)) {
      fields.deadlineAt = f.elements.deadlineAt.value ? new Date(f.elements.deadlineAt.value).toISOString() : null;      // only sent when the player changed it
    }
    const rem = readReminder(f.elements, fields.type);
    if (!existing ? rem : !sameReminder(existing.reminder, rem)) fields.reminder = rem;
    if (state.editId) { await updateQuest(db, state.editId, fields); await refresh(); ui.toast('Quest updated. Past completions are unchanged.'); }
    else { await createQuest(db, fields); await refresh(); ui.toast('Quest created.'); }
  }));

  $('avatar-file').addEventListener('change', guard(async () => {
    const input = $('avatar-file'), file = input.files && input.files[0];
    input.value = '';
    if (!file) return;
    const processor = globalThis.__LIFE_RPG_AVATAR_PROCESSOR__ || processAvatar;   // SEAM: tests replace the image-shrinking step (it needs a real browser canvas)
    await setProfileDetails(db, { avatar: await processor(file) });
    await refresh(); ui.toast('Profile picture updated.');
  }));
  $('reset-form').addEventListener('submit', submitReset);
  $('reset-form').elements.confirm.addEventListener('input', (e) => { $('reset-confirm').disabled = resetBusy || e.target.value !== 'RESET'; });
  $('reset-backup').addEventListener('click', async () => { await onExport(); ui.setResetBackupNote('Backup downloaded. You can continue.'); });
  $('reset-continue').addEventListener('click', () => ui.showResetStep2());
  for (const id of ['reset-cancel', 'reset-cancel2']) $(id).addEventListener('click', () => $('reset-dialog').close());
  $('auth-form').addEventListener('submit', submitAuth);
  $('auth-cancel').addEventListener('click', () => $('auth-dialog').close());
  let lastStatus = null;
  auth.subscribe((a) => {
    if (state.data) render();
    if (a.status === 'recovery' && lastStatus !== 'recovery') onOpenAuth('newpassword');
    if (sync && (a.status === 'signed_in' || a.status === 'signed_out')) { if (a.status === 'signed_in' && lastStatus !== 'signed_in') setupDeclined = false; sync.run(); }
    lastStatus = a.status;
  });
  window.addEventListener('online', () => { auth.refreshState(); if (sync) sync.run(); });
  document.addEventListener('visibilitychange', () => { if (!document.hidden) { auth.refreshState(); if (sync) sync.run(); tick(); } });
  setInterval(tick, 30000);
  $('quest-form').elements.type.addEventListener('change', syncQuestFields);
  if (typeof navigator !== 'undefined' && 'serviceWorker' in navigator) navigator.serviceWorker.register('./sw.js').then((r) => { swReg = r; }).catch(() => { /* reminders still appear inside the app */ });
  setInterval(() => { if (!document.hidden && sync) sync.run(); }, 60000);

  $('reward-dialog').addEventListener('close', guard(async (e) => {
    if (e.target.returnValue !== 'ok') return;
    const f = $('reward-form');
    const fields = { title: f.elements.title.value, description: f.elements.description.value, goldCost: f.elements.goldCost.value === '' ? NaN : Number(f.elements.goldCost.value) };
    if (state.editRewardId) { await updateReward(db, state.editRewardId, fields); await refresh(); ui.toast('Reward updated. Past redemptions are unchanged.'); }
    else { await createReward(db, fields); await refresh(); ui.toast('Reward created.'); }
  }));

  const input = $('import-file');
  input.addEventListener('change', guard(async () => {
    const file = input.files[0];
    input.value = '';
    if (!file) return;
    if (!(await ui.confirmDialog('Replace all progress?', 'Importing replaces your current quests, XP and history with the file contents.', 'Import'))) return;
    await importData(db, await file.text());
    await refresh();
    ui.toast('Backup imported.');
  }));

  try {
    db = await openDatabase();
    sync = createSync({ db, auth, cloud: createCloud(() => auth.getClient()), onData: reload });
    sync.subscribe(({ status, detail }) => {
      syncUi.status = status; syncUi.detail = detail;
      sync.attention().then((att) => { syncUi.attention = att; if (state.data) render(); });
      if (status === 'needs_setup' && !setupDeclined) startSetup();
    });
    await sync.completePendingReset().catch(() => {});   // finish a reset that was interrupted last time
    await refresh();
  }
  catch (e) { ui.toast('Storage is unavailable in this browser: ' + e.message, true); }
  auth.init().catch(() => {}); // never blocks or breaks the app
  try { window.localStorage.setItem('liferpg.booting', '0'); } catch { /* ignore */ }     // the app started: the next start is a normal one
  clearTimeout(window.__bootTimer); const bh = document.getElementById('boot-help'); if (bh) bh.hidden = true;
  if (document.documentElement.getAttribute('data-auto-lite') === '1') ui.toast('Lite mode turned on because the last start did not finish. You can change it in Profile, Appearance.');
}
init();
