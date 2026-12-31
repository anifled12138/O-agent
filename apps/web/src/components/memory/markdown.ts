export function appendBullet(content: string, text: string) {
  const newline = content.includes('\r\n') ? '\r\n' : '\n';
  const separator = content && !content.endsWith('\n') ? newline : '';
  return content + separator + '- ' + text.replace(/\r?\n/g, newline + '  ') + newline;
}
