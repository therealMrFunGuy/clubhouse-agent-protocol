/**
 * The text of a successful tool result. Everything that came off the network sits in the
 * JSON body, after the untrusted-data notice (tools.ts resultNotice). The only text allowed
 * ahead of the notice is a pending-payment instruction this server wrote itself.
 */
import { resultNotice } from './tools.js';
import { isLocalPendingResult } from './pending.js';

export function renderToolText(toolName: string, data: unknown): string {
  const notice = resultNotice(toolName);
  const body = JSON.stringify(data, null, 2);
  const lead = isLocalPendingResult(data) ? `${data.message}\n\n` : '';
  return notice ? `${lead}${notice}\n\n${body}` : `${lead}${body}`;
}
