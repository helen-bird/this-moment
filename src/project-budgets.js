import { moveTaskCategory, normalizeState, setTaskQuotaHistory, syncProjectBudget, taskQuotaTarget } from './core.js';
import { dateKey } from './calendar.js';

const isOpen = task => !task.archived && !task.projectArchived && !Number.isFinite(task.deletedAt) && !Number.isFinite(task.completedAt);

// Migrate the saved journal only. Historical records and stored reports keep
// their original IDs, attribution and content. The old category's ID doubles
// as the new project's budget ID, so today's recorded progress carries over.
export function migrateProjectBudgets(state, now) {
  if (state.projectBudgetMigration) return false;
  const day = dateKey(now, state.settings.timezone);
  const priorProjects = Object.fromEntries(state.tasks.map(task => [task.id, task.projectName || '未分组']));
  const migratedTasks = state.tasks.length > 0 || state.categories.length > 0 || state.projects.length > 0;
  const originalCategories = new Map(state.categories.map(category => [category.id, category]));
  const originalProjectIds = new Set(state.projects.map(project => project.id));
  const projects = new Map(state.projects.map(project => [project.id, project]));
  const detachedParents = [];
  const addProject = (name, quotaMinutes, order = state.projects.length) => {
    const project = { id: crypto.randomUUID(), name, quotaMinutes, createdAt: now, order, archived: false, sections: [] };
    state.projects.push(project);
    projects.set(project.id, project);
    return project;
  };

  // Allocate each old shared budget to a same-name project. Original project
  // membership is captured before moving tasks so historical views stay valid.
  for (const category of originalCategories.values()) {
    if (category.archived) continue;
    const project = addProject(category.name, category.quotaSeconds / 60);
    category.projectId = project.id;
  }
  for (const project of state.projects) {
    project.quotaMinutes ??= 0;
    syncProjectBudget(state, project, now);
  }

  for (const task of state.tasks) {
    const oldCategory = originalCategories.get(task.categoryId);
    const oldTarget = taskQuotaTarget(state, task);
    let project = projects.get(task.projectId);
    if (isOpen(task) && oldCategory?.projectId) project = projects.get(oldCategory.projectId);
    if (isOpen(task) && oldTarget?.kind === 'task') {
      project = addProject(task.title, oldTarget.quotaSeconds / 60);
      const budget = syncProjectBudget(state, project, now);
      budget.carryover = { taskId: task.id, before: now };
    }
    if (project && task.projectId !== project.id) task.sectionId = null;
    task.projectId = project?.id ?? null;
    if (!project || !originalProjectIds.has(project.id)) task.sectionId = null;
    const budget = project ? state.categories.find(category => category.projectId === project.id) : null;
    task.quotaSeconds = 0;
    if (!Number.isFinite(task.completedAt)) setTaskQuotaHistory(task, day);
    moveTaskCategory(state, task, budget?.id ?? null, now, crypto.randomUUID());
  }

  const tasks = new Map(state.tasks.map(task => [task.id, task]));
  for (const task of state.tasks) {
    const parent = tasks.get(task.parentId);
    if (parent && parent.projectId !== task.projectId) {
      detachedParents.push({ taskId: task.id, parentId: task.parentId });
      task.parentId = null;
    }
  }
  state.projectBudgetMigration = { at: now, priorProjects, detachedParents };
  if (migratedTasks) state.revision++;
  normalizeState(state, now);
  return true;
}
