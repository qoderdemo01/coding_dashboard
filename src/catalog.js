export const CATEGORIES = Object.freeze([
  { value: 'INFRA', label: '服务端问题' },
  { value: 'CODE_DEFECT', label: '代码缺陷' },
  { value: 'USER_ENVIRONMENT', label: '用户环境问题' },
  { value: 'AMBIGUITY', label: '理解歧义' },
  { value: 'CONSULTATION_SUGGESTION', label: '咨询建议' },
  { value: 'INVALID', label: '信息不足' },
  { value: 'VERSION_OUTDATED', label: '版本过旧' },
  { value: 'OTHER', label: '其他' },
]);

export const ACTIONS = Object.freeze({
  diagnose_issue: '诊断当前问题',
  close_duplicates: '关闭重复问题并回复完结',
  close_as_duplicate: '标记为重复并关闭',
  close_dws: '钉钉沟通后关闭',
  dispatch_bugfix: '下发修复任务',
  dispatch_cr: '发起代码评审',
  reply_email: '回复并完结',
});

export function categoryLabel(value) {
  return CATEGORIES.find((item) => item.value === value)?.label ?? value;
}
