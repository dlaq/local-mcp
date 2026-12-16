export const MAX_TOAST_COUNT = 3;
export const TOAST_INFO_DURATION_MS = 2800;
export const TOAST_ERROR_DURATION_MS = 4500;
export const TOAST_EXIT_ANIM_MS = 180;

export function resolveToastDuration(isError = false) {
  return isError ? TOAST_ERROR_DURATION_MS : TOAST_INFO_DURATION_MS;
}

export function enqueueToastItem(queue, item, maxCount = MAX_TOAST_COUNT) {
  const cap = Math.max(0, Number(maxCount) || 0);
  const next = Array.isArray(queue) ? queue.slice() : [];
  const evictedIds = [];
  if (cap === 0) {
    return { queue: [], evictedIds: next.map((t) => t.id).filter(Boolean) };
  }
  next.push(item);
  while (next.length > cap) {
    const activeIdx = next.findIndex((t) => !t.leaving);
    const dropIdx = activeIdx >= 0 ? activeIdx : 0;
    const [removed] = next.splice(dropIdx, 1);
    if (removed?.id) evictedIds.push(removed.id);
  }
  return { queue: next, evictedIds };
}

export function markToastLeaving(queue, id) {
  const list = Array.isArray(queue) ? queue : [];
  let changed = false;
  const next = list.map((t) => {
    if (t.id === id && !t.leaving) {
      changed = true;
      return { ...t, leaving: true };
    }
    return t;
  });
  return { queue: next, changed };
}

export function removeToastItem(queue, id) {
  return (Array.isArray(queue) ? queue : []).filter((t) => t.id !== id);
}
