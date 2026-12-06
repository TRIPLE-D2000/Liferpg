// Thin wrapper over the three Supabase server functions. All security lives in the database (see supabase/migrations);
// this file only translates errors into codes the sync engine understands.
import { AuthError } from './auth.js';

export function createCloud(getClient) {
  async function call(fn, args) {
    const client = getClient();
    if (!client) { const e = new Error('Cloud features are unavailable.'); e.code = 'offline'; throw e; }
    let res;
    try { res = await client.rpc(fn, args); }
    catch (e) { const err = new Error(e && e.message ? e.message : 'Network error'); err.code = 'offline'; throw err; }
    if (res.error) {
      const msg = res.error.message || '';
      if (res.error.code === '28000' || /not_authenticated|jwt/i.test(msg)) throw new AuthError('unauthorized', 'Sign in to use cloud features.');
      const err = new Error(msg || 'Cloud error');
      err.code = /failed to fetch|networkerror|load failed|fetch failed/i.test(msg) ? 'offline' : (res.error.code || 'cloud');
      throw err;
    }
    return res.data;
  }
  return {
    push: (deviceId, generation, ops) => call('sync_push', { p_device_id: deviceId, p_generation: generation, p_ops: ops }),
    pull: (generation, since = 0, limit = 500) => call('sync_pull', { p_generation: generation, p_since: since, p_limit: limit }),
    reset: (expected = null) => call('reset_account', { p_expected_generation: expected }),
  };
}
