import { basename } from 'node:path';

export function sessionTitle(title, cwd) {
  if (title !== undefined && (typeof title !== 'string' || !title.trim())) return title;
  const name = title?.trim() || basename(String(cwd || '').trim()) || '新对话';
  return /^GPT(?:$|[\s·:：_-])/u.test(name) ? name : 'GPT · ' + name;
}
