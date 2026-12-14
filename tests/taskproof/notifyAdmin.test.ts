import { describe, it, expect, vi } from 'vitest';
import Database from 'better-sqlite3';
import * as configModule from '../../src/config';
import * as storeModule from '../../src/store';
import { initTaskproofTables } from '../../src/taskproof/records/store';
import {
  formatWorkerDownMessage,
  notifyAdminJobFailure,
  notifyAdminWorkerDown,
} from '../../src/taskproof/http/notifyAdmin';

describe('notifyAdminWorkerDown (Step 1)', () => {
  it('formats a message that says /gui still works', () => {
    const text = formatWorkerDownMessage({ code: 1, signal: null });
    expect(text).toContain('exit 1');
    expect(text).toContain('/gui không bị ảnh hưởng');
  });

  it('sends to the admin chat id', async () => {
    const sendMessage = vi.fn().mockResolvedValue({ messageId: 'm1' });
    const result = await notifyAdminWorkerDown(
      { code: 1, signal: 'SIGKILL' },
      { sendMessage, getAdminChatId: () => 'admin_chat_1' }
    );
    expect(result.sent).toBe(true);
    expect(sendMessage).toHaveBeenCalledOnce();
    expect(sendMessage.mock.calls[0][0]).toBe('admin_chat_1');
    expect(sendMessage.mock.calls[0][1]).toContain('signal=SIGKILL');
  });

  it('does not throw when admin chat id is missing', async () => {
    const sendMessage = vi.fn();
    const result = await notifyAdminWorkerDown(
      { code: 1, signal: null },
      { sendMessage, getAdminChatId: () => '' }
    );
    expect(result.sent).toBe(false);
    expect(result.reason).toBe('missing_admin_chat_id');
    expect(sendMessage).not.toHaveBeenCalled();
  });

  it('does not throw when Zalo send fails', async () => {
    const result = await notifyAdminWorkerDown(
      { code: 1, signal: null },
      {
        getAdminChatId: () => 'admin_chat_1',
        sendMessage: async () => {
          throw new Error('network down');
        },
      }
    );
    expect(result.sent).toBe(false);
    expect(result.reason).toBe('network down');
  });
});

describe('notifyAdminJobFailure', () => {
  it('sends Google\'s sentence to the admin chat and hides the raw key', async () => {
    const sendMessage = vi.fn().mockResolvedValue({ messageId: 'm1' });
    const raw = 'AIzaSySECRETKEY1234567890';
    const result = await notifyAdminJobFailure(
      { kind: 'gemini', sentence: `Key ${raw} bị từ chối (HTTP 403): API key not valid.` },
      { sendMessage, getAdminChatId: () => 'admin_chat_1' }
    );
    expect(result.sent).toBe(true);
    expect(sendMessage.mock.calls[0][0]).toBe('admin_chat_1');
    expect(sendMessage.mock.calls[0][1]).toContain('API key not valid.');
    expect(sendMessage.mock.calls[0][1]).not.toContain(raw);
  });

  it('falls back to config admin recipient when admin_official_chat_id is empty', async () => {
    const db = new Database(':memory:');
    storeModule.initTables(db);
    storeModule.setDatabase(db);
    initTaskproofTables(db);
    configModule.setConfig({
      squads: {},
      recipients: { admin: 'fallback_admin_chat' },
      schedules: [],
      reminders: [],
    });
    const sendMessage = vi.fn().mockResolvedValue({ messageId: 'm2' });
    try {
      const result = await notifyAdminJobFailure(
        { kind: 'gemini', sentence: 'Quota exceeded.' },
        { sendMessage }
      );
      expect(result.sent).toBe(true);
      expect(sendMessage).toHaveBeenCalledWith('fallback_admin_chat', expect.stringContaining('Quota exceeded.'));
    } finally {
      storeModule.setDatabase(null);
      db.close();
    }
  });
});
