function tokens(text) {
  let normalized = String(text ?? '').toLowerCase();
  for (const [alias, canonical] of [['对话', '会话'], ['启动', '发起'], ['失败', '无法']]) {
    normalized = normalized.replaceAll(alias, canonical);
  }
  const latin = normalized.match(/[a-z0-9_.-]+/g) ?? [];
  const chinese = normalized.replace(/[^一-鿿]/g, '');
  const grams = new Set(latin);
  for (let index = 0; index < chinese.length - 1; index += 1) {
    grams.add(chinese.slice(index, index + 2));
  }
  return grams;
}

function jaccard(left, right) {
  const a = tokens(left);
  const b = tokens(right);
  if (!a.size || !b.size) return 0;
  let shared = 0;
  for (const item of a) if (b.has(item)) shared += 1;
  return shared / (a.size + b.size - shared);
}

export function similarity(left, right, { textOnly = false } = {}) {
  const textScore = jaccard(left.description, right.description);
  const productScore = left.product === right.product ? 1 : 0;
  const symptomScore = !textOnly && left.symptomKey && left.symptomKey === right.symptomKey ? 1 : 0;
  const score = Number((textScore * 0.45 + productScore * 0.45 + symptomScore * 0.1).toFixed(3));
  let relation = 'similar_symptom';
  if (!textOnly && left.diagnosisGroup && left.diagnosisGroup === right.diagnosisGroup) relation = 'confirmed_same_cause';
  else if (symptomScore) relation = 'same_failure_stage';
  return { score, textScore, relation };
}

export function similarIssues(current, candidates, { sameUser, unknownIdentity = false }) {
  return candidates
    .filter((item) => item.requestId !== current.requestId)
    .filter((item) => {
      const verifiedPair = current.userVerified && item.userVerified && current.userKey && item.userKey;
      if (unknownIdentity) return !verifiedPair;
      if (!verifiedPair) return false;
      return sameUser ? item.userKey === current.userKey : item.userKey !== current.userKey;
    })
    .map((item) => ({ ...item, ...similarity(current, item, { textOnly: unknownIdentity }) }))
    .filter((item) => item.score >= 0.35 && (item.textScore >= 0.12 || item.relation !== 'similar_symptom'))
    .sort((a, b) => b.score - a.score);
}
