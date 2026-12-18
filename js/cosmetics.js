// Cosmetic catalogue (shared, read-only app content) and pure appearance logic.
// Cosmetics are purely visual: nothing in gameLogic.js or the Gold/XP code reads this file.
// The same list (id, name, category, slot, price) is mirrored in the database (supabase/migrations/*cosmetics.sql) so the
// server can check prices; a test keeps the two identical. To add items: add them here AND in a new migration.

export const CATEGORIES = [
  { id: 'wallpapers', label: 'Wallpapers' },
  { id: 'themes', label: 'Themes' },
  { id: 'profile', label: 'Profile' },
  { id: 'effects', label: 'Effects' },
  { id: 'collectibles', label: 'Collectibles' },
];

export const SLOTS = {
  theme: 'Theme', wallpaper: 'Wallpaper', frame: 'Avatar frame', badge: 'Badge', plate: 'Nameplate', title: 'Title',
  fx_levelup: 'Level-up effect', fx_complete: 'Completion effect', fx_sound: 'Sound', companion: 'Companion', trophy: 'Trophy',
};

export const CATALOG = [
  { id: 'wall-stars', name: 'Starfield', category: 'wallpapers', slot: 'wallpaper', price: 100, description: 'A quiet night sky behind everything.',
    css: 'radial-gradient(1.5px 1.5px at 20px 30px, rgba(255,255,255,.85), transparent), radial-gradient(1px 1px at 90px 65px, rgba(255,255,255,.6), transparent), linear-gradient(180deg,#0b1020,#1a2040)', size: '140px 100px, 140px 100px, auto' },
  { id: 'wall-sunrise', name: 'Sunrise', category: 'wallpapers', slot: 'wallpaper', price: 100, description: 'A warm gradient for fresh starts.',
    css: 'linear-gradient(180deg,#2b1b3d 0%,#6b2d5c 40%,#e0735c 80%,#f2b84b 100%)', size: 'auto' },
  { id: 'theme-dusk', name: 'Dusk', category: 'themes', slot: 'theme', price: 150, description: 'Soft violet colours.',
    vars: { '--bg': '#1c1830', '--panel': '#2a2442', '--line': '#433a66', '--text': '#ece9f7', '--muted': '#a59fc4', '--xp': '#f2b84b', '--ok': '#7fd1c1', '--field': '#15112a' } },
  { id: 'theme-forest', name: 'Forest', category: 'themes', slot: 'theme', price: 150, description: 'Deep greens, calm and focused.',
    vars: { '--bg': '#14221b', '--panel': '#1d3126', '--line': '#2f4d3b', '--text': '#e8f3ec', '--muted': '#9ab8a6', '--xp': '#e9c46a', '--ok': '#6fcf97', '--field': '#0f1a14' } },
  { id: 'theme-daylight', name: 'Daylight', category: 'themes', slot: 'theme', price: 250, description: 'A bright, paper-like look.',
    vars: { '--bg': '#f4f1ea', '--panel': '#ffffff', '--line': '#d8d2c4', '--text': '#1f2430', '--muted': '#6b6f7a', '--xp': '#b7791f', '--ok': '#2f855a', '--danger': '#c0392b', '--field': '#ebe6da' } },
  { id: 'frame-gold', name: 'Gold frame', category: 'profile', slot: 'frame', price: 150, description: 'A golden ring around your avatar.', className: 'frame-gold' },
  { id: 'badge-star', name: 'Star badge', category: 'profile', slot: 'badge', price: 40, description: 'A small star beside your name.', emoji: '\u2B50' },
  { id: 'badge-flame', name: 'Flame badge', category: 'profile', slot: 'badge', price: 40, description: 'A small flame beside your name.', emoji: '\uD83D\uDD25' },
  { id: 'plate-gilded', name: 'Gilded nameplate', category: 'profile', slot: 'plate', price: 120, description: 'Your name in shimmering gold.', className: 'plate-gilded' },
  { id: 'title-steady', name: 'Title: the Steady', category: 'profile', slot: 'title', price: 80, description: 'Shows "the Steady" after your name.', text: 'the Steady' },
  { id: 'fx-sparkle', name: 'Level-up sparkle', category: 'effects', slot: 'fx_levelup', price: 120, description: 'A burst of sparkles when you level up.', kind: 'sparkle' },
  { id: 'fx-confetti', name: 'Completion confetti', category: 'effects', slot: 'fx_complete', price: 90, description: 'Confetti when you finish a quest.', kind: 'confetti' },
  { id: 'fx-chime', name: 'Soft chime', category: 'effects', slot: 'fx_sound', price: 60, description: 'A gentle sound on completions and level-ups.', kind: 'chime' },
  { id: 'pet-owl', name: 'Tiny owl', category: 'collectibles', slot: 'companion', price: 200, description: 'A little companion that keeps you company.', emoji: '\uD83E\uDD89' },
  { id: 'trophy-gold', name: 'Golden trophy', category: 'collectibles', slot: 'trophy', price: 300, description: 'A shiny trophy for your shelf.', emoji: '\uD83C\uDFC6' },
];

const BY_ID = new Map(CATALOG.map((i) => [i.id, i]));
export const itemById = (id) => BY_ID.get(id) || null;
export const itemsIn = (category) => CATALOG.filter((i) => i.category === category);

// What the interface should look like, from the equipped slots. Items that are not owned are ignored (e.g. after a reset).
export function appearanceFor(equipped, ownedIds, { effectsOff = false } = {}) {   // effectsOff: a temporary Discipline restriction (nothing is lost or un-owned)
  const owned = new Set(ownedIds);
  const pick = {};
  for (const e of equipped || []) {
    const item = e.itemId && itemById(e.itemId);
    if (item && item.slot === e.slot && owned.has(item.id)) pick[e.slot] = item;
  }
  return {
    themeVars: pick.theme ? pick.theme.vars : null,
    wallpaper: pick.wallpaper ? { css: pick.wallpaper.css, size: pick.wallpaper.size } : null,
    frame: pick.frame ? pick.frame.className : null,
    plate: pick.plate ? pick.plate.className : null,
    badge: pick.badge ? pick.badge.emoji : null,
    title: pick.title ? pick.title.text : null,
    companion: pick.companion ? pick.companion.emoji : null,
    trophy: pick.trophy ? pick.trophy.emoji : null,
    fx: effectsOff ? { levelup: null, complete: null, sound: null } : { levelup: pick.fx_levelup ? pick.fx_levelup.kind : null, complete: pick.fx_complete ? pick.fx_complete.kind : null, sound: pick.fx_sound ? pick.fx_sound.kind : null },
    hasIdentity: !!(pick.frame || pick.plate || pick.badge || pick.title || pick.companion || pick.trophy),
  };
}
