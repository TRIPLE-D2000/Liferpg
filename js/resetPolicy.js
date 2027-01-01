// Reset Account is limited to once every 30 days. The server enforces it with its own clock (so a phone's clock cannot be wound
// back to cheat); this pure helper lets the screens show the date and avoid pointless attempts.
export const RESET_COOLDOWN_DAYS = 30;
const DAY = 86400000;

export function resetStatus(lastResetIso, nowMs) {
  const last = lastResetIso ? Date.parse(lastResetIso) : NaN;
  if (Number.isNaN(last)) return { allowed: true, availableAt: null, daysLeft: 0 };
  const at = last + RESET_COOLDOWN_DAYS * DAY;
  return nowMs >= at ? { allowed: true, availableAt: null, daysLeft: 0 } : { allowed: false, availableAt: new Date(at).toISOString(), daysLeft: Math.ceil((at - nowMs) / DAY) };
}

export const niceDate = (iso) => new Date(iso).toLocaleDateString([], { day: 'numeric', month: 'long', year: 'numeric' });
export const limitMessage = (availableAtIso) => `You can reset your account once every ${RESET_COOLDOWN_DAYS} days. Your next reset is available on ${niceDate(availableAtIso)}. Nothing was erased.`;
