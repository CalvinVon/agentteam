import { readFileSync } from 'node:fs';
import { dirname, extname, isAbsolute, join, relative } from 'node:path';
import { homedir } from 'node:os';
import { createHash, randomUUID } from 'node:crypto';
import { verifiedBytes } from './contracts.mjs';
import { briefLine, displayBrief } from './question-brief.mjs';

const officeId = /^agent-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const sha256 = value => createHash('sha256').update(value).digest('hex');

function check(ok, detail) {
  if (!ok) throw Object.assign(new Error(`question_material: ${detail}`), { code: 'question_material' });
}

function verifyFile(file, contract) {
  check(file && typeof file.sha256 === 'string' && /^[0-9a-f]{64}$/.test(file.sha256), '材料需要明确的 SHA-256');
  const actual = verifiedBytes(file.path, contract);
  check(actual.sha256 === file.sha256, '材料字节与冻结摘要不一致');
  return actual;
}

export function reviewMarkdown(brief, reviewPath, publicationPath, change) {
  const path = relative(dirname(reviewPath), publicationPath).split('/').map(encodeURIComponent).join('/');
  const plain = displayBrief(brief, 700, undefined, change).replace(/[\\`*_{}\[\]<>()#+.!|~&]/g, '\\$&');
  return `${plain.split('\n').join('  \n')}  \n[打开 HTML 简报](./${path})\n`;
}

export function freezeMaterials(brief, publicationInput, reviewInput, contract, change) {
  if (brief.kind !== 'complex') {
    check(publicationInput === undefined && reviewInput === undefined, '仅复杂决定可关联发布和文件审核');
    return {};
  }
  check(publicationInput && typeof publicationInput.ref === 'string' && officeId.test(publicationInput.ref), '需要指定发布记录 ID');
  const { ref, room, title, version, materials = [] } = publicationInput;
  [room, title, version].forEach(briefLine);
  check(Array.isArray(materials), '辅助材料须为带版本的文件列表');
  const html = verifyFile(publicationInput, contract);
  check(extname(html.path).toLowerCase() === '.html', '复杂决定需要 HTML 简报');
  const bytes = readFileSync(html.path);
  check(sha256(bytes) === html.sha256 && /<(?:figure|table|svg)(?:\s|>)/i.test(bytes.toString('utf8')), 'HTML 简报需要关联本次决定的图或表');
  const publication = { ref, room, title, version, ...html, materials: materials.map(material => {
    const file = verifyFile(material, contract);
    return { version: briefLine(material.version), ...file };
  }) };
  if (reviewInput === undefined) return { publication };
  check(typeof reviewInput?.path === 'string' && isAbsolute(reviewInput.path) && extname(reviewInput.path) === '.md'
    && Object.keys(reviewInput).every(key => ['path', 'sha256'].includes(key)), 'Files 审核只接受绝对 Markdown 路径和摘要，标签由适配器分配');
  const md = verifyFile(reviewInput, contract);
  check(extname(md.path) === '.md' && sha256(reviewMarkdown(brief, md.path, html.path, change)) === md.sha256,
    'Files 入口需使用同版一屏短简报及 HTML 入口');
  return { publication, file_review: { ...md, key: `review.path.${randomUUID()}` } };
}

export function verifyQuestionMaterials(question, contract, live) {
  const { publication, file_review, member } = question;
  if (!publication) return;
  const html = verifyFile(publication, contract);
  check(html.path === publication.path, '已冻结的发布路径发生变更');
  for (const file of [...publication.materials, ...(file_review ? [file_review] : [])]) {
    check(verifyFile(file, contract).path === file.path, '已冻结的材料路径发生变更');
  }
  if (live) {
    const home = process.env.HERDR_APP_HOME || join(homedir(), '.config', 'herdr-app');
    let record;
    try { record = JSON.parse(readFileSync(join(home, 'agent-office-publications', `${publication.ref}.json`), 'utf8')); }
    catch (error) { check(false, `无法读取已绑定的 office 发布记录 (${error.code ?? 'JSON'})`); }
    check(record?.version === 1 && record.id === publication.ref && record.roomKey === publication.room && record.name === publication.title
      && record.kind === 'file' && record.published === true && record.path === publication.path
      && record.author?.terminal === member.address && record.author.createdMs === member.created_ms,
    '发布记录与本人、房间或冻结文件不一致');
  }
}
