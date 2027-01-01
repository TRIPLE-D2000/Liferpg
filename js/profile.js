// Profile details: display name and profile picture. Pure rules plus one browser-only helper (processAvatar).
// A picture is cropped to a square and shrunk to 128x128 on the device, so it stays a few KB and can sync like any setting.
export const NAME_MAX = 40;
export const AVATAR_MAX_CHARS = 60000;                       // matches the server check
const AVATAR_RE = /^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/=]+$/;

export function validateName(raw) {
  const n = typeof raw === 'string' ? raw.replace(/\s+/g, ' ').trim() : '';
  if (!n) throw new Error('Please enter a name.');
  if ([...n].length > NAME_MAX) throw new Error(`Names can be at most ${NAME_MAX} characters.`);
  return n;
}

// null removes the picture. Anything else must be a small image data URL.
export function validateAvatar(v) {
  if (v === null) return null;
  if (typeof v !== 'string' || !AVATAR_RE.test(v)) throw new Error('That picture is not a supported image.');
  if (v.length > AVATAR_MAX_CHARS) throw new Error('That picture is too large.');
  return v;
}

// The centred square of a w x h image.
export function cropSquare(w, h) {
  const side = Math.min(w, h);
  return { sx: Math.floor((w - side) / 2), sy: Math.floor((h - side) / 2), side };
}

export const initialOf = (name) => ([...String(name || '').trim()][0] || 'P').toUpperCase();

// Browser only: turn a chosen image file into a small square JPEG data URL.
export async function processAvatar(file, size = 128) {
  if (!file || !/^image\//.test(file.type || '')) throw new Error('Please choose an image file.');
  if (file.size > 10 * 1024 * 1024) throw new Error('That picture is too large. Choose one under 10 MB.');
  let source, width, height, cleanup = () => {};
  try {
    if (typeof createImageBitmap === 'function') { source = await createImageBitmap(file); width = source.width; height = source.height; }
    else {
      const url = URL.createObjectURL(file);
      cleanup = () => URL.revokeObjectURL(url);
      source = await new Promise((res, rej) => { const img = new Image(); img.onload = () => res(img); img.onerror = () => rej(new Error('decode')); img.src = url; });
      width = source.naturalWidth; height = source.naturalHeight;
    }
  } catch { throw new Error('Could not read that picture. Try a JPEG or PNG.'); }
  try {
    const { sx, sy, side } = cropSquare(width, height);
    const canvas = document.createElement('canvas'); canvas.width = canvas.height = size;
    canvas.getContext('2d').drawImage(source, sx, sy, side, side, 0, 0, size, size);
    for (const q of [0.85, 0.7, 0.55]) { const url = canvas.toDataURL('image/jpeg', q); if (url.length <= AVATAR_MAX_CHARS) return validateAvatar(url); }
    throw new Error('Could not shrink that picture enough. Try a different one.');
  } finally { cleanup(); }
}
