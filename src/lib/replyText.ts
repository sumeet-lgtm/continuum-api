// What the person actually wrote, without the email they were answering. Our own mail ends in an "Unsubscribe:" line,
// so classifying the quoted copy would opt out someone who only said yes.

const QUOTE_STARTS = /^[ \t]*(>|On\b[^\n]{0,200}(\n[^\n]{0,100})?wrote:|-{2,}\s*Original Message|From:\s.+\n\s*(Sent|Date):|_{8,}|Unsubscribe:\s)/im;

export function ownWords(text: string): string {
  const t = text.replace(/\r\n/g, '\n').replace(/<blockquote[\s\S]*$/i, '').replace(/<\/?[a-z][^<>\n]*>/gi, ' ');
  const cut = t.search(QUOTE_STARTS);
  let head = cut >= 0 ? t.slice(0, cut) : t;
  // They wrote underneath the quote instead: keep the lines that are not quoted.
  if (!head.trim()) head = t.split('\n').filter((l) => !/^\s*>/.test(l) && !/wrote:\s*$/.test(l)).join('\n');
  return head.replace(/If you would rather not hear from us,[^\n]*/gi, '').replace(/Unsubscribe:\s*\S+/gi, '').trim();
}
