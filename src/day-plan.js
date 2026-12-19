const slotIds = new Set(Array.from({ length: 24 }, (_, hour) => String(hour)));
const hourKinds = new Set(['free', 'short', 'long', 'rest']);

export function saveDayPlan(state, data, day, eligible, ClientError) {
  if (data.day !== day) throw new ClientError('日期已切换，请重新打开时段安排。', 409);
  const previous = state.dayPlans?.[day];
  if (data.expectedPlanVersion !== (previous?.version || 0))
    throw new ClientError('时段安排已在其他页面更新，请载入最新安排。', 409);
  if (!data.blocks || typeof data.blocks !== 'object' || Array.isArray(data.blocks))
    throw new ClientError('时段安排无效。');

  const hours = data.planHours;
  if (hours !== undefined && (!Array.isArray(hours) || hours.length !== 24
    || !Array.from(hours).every(kind => hourKinds.has(kind))))
    throw new ClientError('时段设置无效。');

  const blocks = {};
  const tasks = new Map(state.tasks.map(task => [task.id, task]));
  for (const [slot, value] of Object.entries(data.blocks)) {
    // Keep an existing unsplit overnight entry editable without inventing an hour for it.
    const carry = slot === 'overnight' && previous?.blocks?.overnight;
    if ((!slotIds.has(slot) && !carry) || !value || typeof value.note !== 'string' || value.note.length > 180
      || !Array.isArray(value.taskIds) || value.taskIds.length > 100)
      throw new ClientError('时段安排无效。');
    const existing = new Set(previous?.blocks?.[slot]?.taskIds || []);
    const taskIds = [...new Set(value.taskIds)];
    for (const id of taskIds) {
      if (typeof id !== 'string' || !tasks.has(id) || (!existing.has(id) && !eligible(tasks.get(id))))
        throw new ClientError('有任务已不在今天，请核对后再保存。', 409);
    }
    const note = value.note.trim();
    if (note || taskIds.length) blocks[slot] = { note, taskIds };
  }

  // Validate the complete plan before changing the reusable daily preferences.
  if (hours !== undefined) state.settings.planHours = [...hours];
  state.dayPlans ||= {};
  state.dayPlans[day] = { version: (previous?.version || 0) + 1, blocks };
}
