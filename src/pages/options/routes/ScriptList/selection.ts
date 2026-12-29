/** 选择状态跨搜索/筛选累积，因此选中项可能不在当前可见列表里；这里的判断都以可见项为准 */
export function summarizeSelection(visibleIds: string[], selected: ReadonlySet<string>) {
  const visibleSelected = visibleIds.filter((id) => selected.has(id)).length;
  return {
    allSelected: visibleIds.length > 0 && visibleSelected === visibleIds.length,
    hiddenCount: selected.size - visibleSelected,
  };
}

/** 全选/取消全选只改变可见项，看不见的选中项保持不变 */
export function toggleAllVisible(selected: ReadonlySet<string>, visibleIds: string[]): Set<string> {
  const next = new Set(selected);
  const { allSelected } = summarizeSelection(visibleIds, selected);
  for (const id of visibleIds) {
    if (allSelected) next.delete(id);
    else next.add(id);
  }
  return next;
}

export function keepVisible(selected: ReadonlySet<string>, visibleIds: string[]): Set<string> {
  return new Set(visibleIds.filter((id) => selected.has(id)));
}
