// Pure mappers between local (IndexedDB, camelCase) records and cloud (Postgres, snake_case) rows.
// No DOM, no database access: easy to test and shared by the outbox (db.js) and the sync engine (sync.js).
const iso = (v) => (v == null ? v : new Date(v).toISOString());

export const questToPayload = (q, base = 0) => ({
  id: q.id, title: q.title, finish_condition: q.finishCondition || '', type: q.type, effort_tier: q.effortTier,
  attribute_id: q.attributeId, xp_reward: q.xpReward, status: q.status === 'abandoned' ? 'archived' : q.status, is_gold_eligible: q.isGoldEligible !== false,
  created_at: q.createdAt, updated_at: q.updatedAt || q.createdAt, base_revision: base,
});
export const questFromRow = (r) => ({
  id: r.id, title: r.title, finishCondition: r.finish_condition || '', type: r.type, effortTier: r.effort_tier,
  attributeId: r.attribute_id, xpReward: r.xp_reward, status: r.status, isGoldEligible: r.is_gold_eligible,
  createdAt: iso(r.created_at), updatedAt: iso(r.updated_at), revision: r.revision,
});

export const completionToPayload = (c) => ({
  id: c.id, quest_id: c.questId, period_key: c.periodKey, quest_title_snapshot: c.questTitleSnapshot, attribute_id: c.attributeId,
  effort_tier: c.effortTier || null, xp_awarded: c.xpAwarded, gold_awarded: c.goldAwarded || 0, completed_at: c.completedAt,
});
export const completionFromRow = (r) => {
  const c = { id: r.id, questId: r.quest_id, periodKey: r.period_key, questTitleSnapshot: r.quest_title_snapshot, attributeId: r.attribute_id,
    xpAwarded: r.xp_awarded, goldAwarded: r.gold_awarded, completedAt: iso(r.completed_at) };
  if (r.effort_tier) c.effortTier = r.effort_tier;
  return c;
};

export const ledgerToPayload = (l) => ({
  id: l.id, amount: l.amount, reason: l.reason, related_completion_id: l.relatedCompletionId || null,
  related_redemption_id: l.relatedRedemptionId || null, related_cosmetic_id: l.relatedCosmeticId || null,
  created_at: l.createdAt, transaction_key: l.transactionKey,
});
export const ledgerFromRow = (r) => {
  const l = { id: r.id, amount: r.amount, reason: r.reason, relatedCompletionId: r.related_completion_id || null,
    relatedRedemptionId: r.related_redemption_id || null, createdAt: iso(r.created_at), transactionKey: r.transaction_key };
  if (r.related_cosmetic_id) l.relatedCosmeticId = r.related_cosmetic_id;
  return l;
};

export const rewardToPayload = (r, base = 0) => ({
  id: r.id, title: r.title, description: r.description || '', gold_cost: r.goldCost, is_active: r.isActive !== false,
  created_at: r.createdAt, updated_at: r.updatedAt || r.createdAt, base_revision: base,
});
export const rewardFromRow = (r) => ({
  id: r.id, title: r.title, description: r.description || '', goldCost: r.gold_cost, isActive: r.is_active,
  createdAt: iso(r.created_at), updatedAt: iso(r.updated_at), revision: r.revision,
});

export const redemptionToPayload = (d) => ({
  id: d.id, reward_id: d.rewardId, reward_title_snapshot: d.rewardTitleSnapshot, gold_spent: d.goldSpent, redeemed_at: d.redeemedAt,
});
export const redemptionFromRow = (r) => {
  const d = { id: r.id, rewardId: r.reward_id, rewardTitleSnapshot: r.reward_title_snapshot, goldSpent: r.gold_spent, status: r.status, redeemedAt: iso(r.redeemed_at) };
  if (r.refunded_at) d.refundedAt = iso(r.refunded_at);
  return d;
};

export const settingsToPayload = (fields, base) => ({ ...fields, base_revision: base });
export const settingsFromRow = (r) => ({ displayName: r.display_name, avatar: r.avatar ?? null, difficultyMode: r.difficulty_mode, weeklyTargetDays: r.weekly_target_days, revision: r.revision });

export const cosmeticPurchasePayload = (own, debit, item) => ({
  item_id: own.itemId, price_paid: own.pricePaid, ledger_id: debit.id, transaction_key: debit.transactionKey,
  reason: debit.reason, acquired_at: own.acquiredAt,
});
export const ownershipFromRow = (r) => ({ itemId: r.item_id, source: r.source, pricePaid: r.price_paid, acquiredAt: iso(r.acquired_at) });
export const equippedFromRow = (r) => ({ slot: r.slot, itemId: r.item_id || null, revision: r.revision, updatedAt: iso(r.updated_at) });

// Which local record an op edits (ops on the same record are coalesced while still unsent). null = append-only.
export const recordKeyOf = (type, p) => {
  if (type.startsWith('quest.')) return `quest:${p.id}`;
  if (type.startsWith('reward.')) return `reward:${p.id}`;
  if (type === 'settings.update') return 'settings';
  if (type === 'cosmetic.equip') return `equip:${p.slot}`;
  return null;
};
export const isEditOp = (type) => ['quest.upsert', 'quest.delete', 'reward.upsert', 'settings.update', 'cosmetic.equip'].includes(type);
