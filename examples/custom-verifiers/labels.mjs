export function coverage(output, context) {
  const { required } = context.config;
  const labels = new Set(output.split(",").map(label => label.trim().toLowerCase()));
  const found = required.filter(label => labels.has(label)).length;
  return {
    score: found / required.length,
    reason: `${found}/${required.length} required labels`,
  };
}
