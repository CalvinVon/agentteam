import { createHash } from 'node:crypto';

function check(ok, detail) {
  if (!ok) throw Object.assign(new Error(`question_brief: ${detail}`), { code: 'question_brief' });
}

export function briefLine(value) {
  check(typeof value === 'string' && value.trim() === value && value.length > 0 && value.length <= 160
    && !/[\p{C}\p{Zl}\p{Zp}]/u.test(value), '请使用不超过 160 字符的单行短句');
  return value;
}

export function normalizeBrief(question, input) {
  const prompt = briefLine(question);
  if (input === undefined) return { version: 1, kind: 'clarification', prompt };
  check(input?.version === 1 && ['simple', 'complex'].includes(input.kind)
    && (input.prompt === undefined || input.prompt === prompt), '决策格式或问题正文不一致');
  const { kind, impact, recommendation, reason, delay, scope, choices } = input;
  [impact, recommendation, reason, delay, scope].forEach(briefLine);
  check(Array.isArray(choices) && choices.length >= 2 && choices.length <= 4, '请提供 2 到 4 项不同选择');
  const options = choices.map(choice => {
    check(typeof choice?.id === 'string' && /^[A-Za-z][A-Za-z0-9_-]{0,15}$/.test(choice.id), '选项 ID 无效');
    return { id: choice.id, label: briefLine(choice.label), effect: briefLine(choice.effect) };
  });
  check(new Set(options.flatMap((c, i) => [c.id, c.label, String(i + 1)])).size === options.length * 3, '选项 ID、名称或序号有歧义');
  const brief = { version: 1, kind, prompt, impact, recommendation, reason, delay, scope, choices: options };
  if (input.resume !== undefined) {
    const { dependency_id, version, material_use, next_action, allow_choices } = input.resume ?? {};
    [dependency_id, version, next_action].forEach(briefLine);
    check(['decision', 'execution'].includes(material_use), '请明确材料用于决定还是仅用于执行');
    check(Array.isArray(allow_choices) && new Set(allow_choices).size === allow_choices.length
      && allow_choices.every(id => options.some(c => c.id === id)), '允许执行的选项须为不重复的原选项 ID');
    brief.resume = { dependency_id, version, material_use, next_action, allow_choices: [...allow_choices].sort() };
  }
  return brief;
}

export function displayBrief(brief, width = 80, reference, change) {
  check(Number.isSafeInteger(width) && width >= 6, '当前窗口没有足够的显示列');
  const lines = [brief.prompt];
  if (change) lines.push(`更新：${briefLine(change)}`);
  if (brief.choices) lines.push(`影响：${brief.impact}`, `建议：${brief.recommendation}。${brief.reason}`,
    `若等待：${brief.delay}`, `范围：${brief.scope}`);
  const rule = brief.resume;
  if (rule) lines.push(`下一步：${rule.next_action}`, `${rule.material_use === 'decision' ? '决定必需' : '仅执行所需'}：${rule.dependency_id} ${rule.version}`);
  brief.choices?.forEach((c, i) => {
    const effect = rule ? (rule.allow_choices.includes(c.id) ? '（允许下一步）' : '（不允许下一步）') : '';
    lines.push(`${i + 1}. ${c.label} — ${c.effect}${effect}`);
  });
  if (reference) lines.push(`图解：${briefLine(reference)}`);
  const body = lines.join('\n');
  // 预留原生输入框边距。非 ASCII 字符按两列保守估计，宽字符不会拆在行尾。
  const columns = width - 4;
  let rows = lines.length;
  for (const line of lines) {
    let used = 0;
    for (const char of line) {
      const cells = char.codePointAt(0) > 127 ? 2 : 1;
      if (used + cells > columns) { rows++; used = 0; }
      used += cells;
    }
  }
  check(rows <= 12 && body.length <= 700, '请把简报缩至当前窗口 12 行及 700 字符以内');
  return body;
}

export function choose(brief, answer) {
  const token = answer.trim();
  return brief.choices?.find((c, i) => [c.id, c.label, String(i + 1)].includes(token))?.id ?? null;
}

export const briefDigest = brief => createHash('sha256').update(JSON.stringify(brief)).digest('hex');