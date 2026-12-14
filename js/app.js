// State coordination and event wiring.
import { openDatabase, getState, purchaseCosmetic, equipCosmetic, createQuest, updateQuest, changeQuestStatus, deleteQuest, completeQuest, setDifficultyMode, setWeeklyTarget, exportData, importData, createReward, updateReward, setRewardActive, redeemReward, refundRedemption, DuplicateCompletionError } from './db.js';
import { levelFromXp, localDayKey, goldAwardFor } from './gameLogic.js';
import { createAuth } from './auth.js';
import { createSync, describeLink, ResetError } from './sync.js';
import { createCloud } from './cloudDb.js';
import { appearanceFor } from './cosmetics.js';
import * as ui from './ui.js';

let db;
// SEAM: tests may provide a fake Supabase loader; in production this is always undefined.
const auth = createAuth({ load: globalThis.__LIFE_RPG_SUPABASE_LOADER__ || undefined, redirectTo: location.origin + location.pathname });
let authMode = 'signin', authBusy = false;
let sync = null, setupBusy = false, setupDeclined = false, resetBusy = false;
const syncUi = { status: 'signed_out', detail: '', attention: null };
const inFlight = new Set();
const state = { styleCategory: 'wallpapers', look: null, screen: 'home', filter: 'all', showAnyway: false, expanded: new Set(), editId: null, editRewardId: null, data: null };
const $ = (id) => document.getElementById(id);

async function reload() {   // re-read local data and redraw (used after sync brings changes in)
  state.data = await getState(db);
  ui.setAttributeOptions(state.data.attributes);
  render();
}
async function refresh() {  // after a local change: redraw, then let the sync engine pick it up
  await reload();
  if (sync) sync.onLocalChange();
}
function render() {
  const look = appearanceFor(state.data.equippedCosmetics, state.data.cosmeticOwnership.map((o) => o.itemId));
  state.look = look; ui.applyAppearance(look);
  const s = { ...state.data, now: new Date(), account: auth.getState(), sync: syncUi, look };
  ui.renderSyncPill(syncUi.status, auth.getState().status);
  ui.renderHome(s, { filter: state.filter, showAnyway: state.showAnyway, expanded: state.expanded,
    onFilter, onComplete, onNew, onEdit, onStatus, onDelete, onExpand, onToggleRest });
  ui.renderStyle(s, { category: state.styleCategory, onCategory, onBuy, onEquip, onUnequip });
  ui.renderRewards(s, { onNewReward, onEditReward, onArchiveReward, onRestoreReward, onRedeem, onRefund });
  ui.renderProfile(s, { onMode, onTarget, onExport, onImport, onSignOut, onOpenAuth, onSyncNow, onSetupSync, onResolve, onRetryFailed, onDismissNotice, onResetAccount, onDownloadStaleBackup, onDiscardStaleBackup });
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
  const look = state.look;   // optional cosmetic effects (visual only)
  if (look) { if (look.fx.complete) ui.playEffect(look.fx.complete); if (after > before && look.fx.levelup) ui.playEffect(look.fx.levelup); if (look.fx.sound) ui.playEffect(look.fx.sound); }
});

function openQuestDialog(q) {
  const d = $('quest-dialog'), f = $('quest-form');
  state.editId = q ? q.id : null;
  f.reset();
  if (q) {
    f.elements.title.value = q.title; f.elements.finishCondition.value = q.finishCondition || ''; f.elements.type.value = q.type;
    f.elements.attributeId.value = q.attributeId; f.elements.effortTier.value = q.effortTier; f.elements.isGoldEligible.checked = q.isGoldEligible !== false;
  }
  $('quest-dialog-title').textContent = q ? 'Edit quest' : 'New quest';
  $('quest-submit').textContent = q ? 'Save changes' : 'Create quest';
  d.returnValue = '';
  d.showModal();
}
const onNew = () => openQuestDialog(null);
const onEdit = (q) => openQuestDialog(q);

const STATUS_TOAST = { pause: 'Quest paused.', resume: 'Quest resumed.', archive: 'Quest archived.', restore: 'Quest restored.' };
const onStatus = guard(async (q, action) => {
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

function downloadText(text, filename) {
  const a = Object.assign(document.createElement('a'), { href: URL.createObjectURL(new Blob([text], { type: 'application/json' })), download: filename });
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
  ui.fillQuestForm();
  document.querySelectorAll('.tabs button').forEach((b) => b.addEventListener('click', () => { state.screen = b.dataset.screen; render(); }));

  $('quest-dialog').addEventListener('close', guard(async (e) => {
    if (e.target.returnValue !== 'ok') return;
    const f = $('quest-form');
    const fields = { title: f.elements.title.value, finishCondition: f.elements.finishCondition.value, type: f.elements.type.value, attributeId: f.elements.attributeId.value,
      effortTier: f.elements.effortTier.value, isGoldEligible: f.elements.isGoldEligible.checked };
    if (state.editId) { await updateQuest(db, state.editId, fields); await refresh(); ui.toast('Quest updated. Past completions are unchanged.'); }
    else { await createQuest(db, fields); await refresh(); ui.toast('Quest created.'); }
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
  document.addEventListener('visibilitychange', () => { if (!document.hidden) { auth.refreshState(); if (sync) sync.run(); } });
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
}
init();
