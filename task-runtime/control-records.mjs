// 控制预审与事务重验使用同一项目记录集合，包含既有原生绑定及任务调用记录。
export function scopeRecords(records, id) {
  const taskIds = new Set(records.filter(row => row.kind === 'task' && row.body.project_id === id).map(row => row.id));
  return records.filter(row => row.body.project_id === id || (row.kind === 'project' && row.id === id)
    || (row.kind === 'native' && row.id === `${id}:${row.body.member?.address}`)
    || (row.kind === 'native-call' && taskIds.has(row.body.task_id)));
}
