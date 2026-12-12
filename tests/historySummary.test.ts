import { describe, it, expect } from 'vitest';
import Database from 'better-sqlite3';
import { initTables, appendSendHistory } from '../src/store';
import { initPatrolTables } from '../src/patrol/repository';
import { initTaskproofTables } from '../src/taskproof/records/store';
import { buildHistorySummary, listHistoryEntries } from '../src/store/historySummary';

const config = {
  squads: {
    main: {
      display_name: 'Tiểu đội 2',
      sheet_tab_gate_duty: 'Tab',
      header_style: 'two_row_merged' as const,
    },
    culi: {
      display_name: 'Tiểu đội culi',
      sheet_tab_gate_duty: 'Tab culi',
      header_style: 'single_row' as const,
    },
  },
  schedules: [
    { key: 'main_duty', label: 'Trực', squad: 'main', type: 'gate_duty', recipients: [], auto_send_time: '20:00', enabled: true },
    { key: 'culi_duty', label: 'Culi', squad: 'culi', type: 'gate_duty', recipients: [], auto_send_time: '19:30', enabled: true },
    {
      key: 'patrol_summary',
      label: 'Tuần tra',
      squad: 'main',
      type: 'gate_duty_patrol_only',
      recipients: [],
      auto_send_time: '21:00',
      enabled: true,
    },
  ],
};

function record(db: Database.Database, scheduleKey: string, result: 'success' | 'failure'): void {
  appendSendHistory(
    {
      timestamp: '2026-12-01T12:00:00.000Z',
      schedule_key: scheduleKey,
      chat_id: 'chat',
      result,
      old_message_deleted: false,
    },
    db
  );
}

describe('history summary', () => {
  it('splits squad sends, patrol reminders, and task close reasons', () => {
    const db = new Database(':memory:');
    initTables(db);
    initPatrolTables(db);
    initTaskproofTables(db);

    record(db, 'main_duty', 'success');
    record(db, 'main_duty', 'failure');
    record(db, 'culi_duty', 'success');
    record(db, 'patrol_summary', 'success');
    record(db, 'patrol_summary', 'failure');
    record(db, 'mystery', 'success');

    db.prepare(
      `INSERT INTO patrol_daily_status
        (date, group_id, sender_id, leader_user_id, reminder_count, created_at, updated_at)
       VALUES ('01/12/2026', 'g', 's', 'l', 2, 't', 't')`
    ).run();
    db.prepare(
      `INSERT INTO patrol_reporter_status
        (date, site_key, reporter_user_id, reminder_count, created_at, updated_at)
       VALUES ('01/12/2026', 'site_1', 'u1', 1, 't', 't')`
    ).run();
    db.prepare(
      `INSERT INTO patrol_summary_status (date, summary_sent, created_at, updated_at)
       VALUES ('01/12/2026', 1, 't', 't')`
    ).run();

    const insertTask = db.prepare(
      `INSERT INTO tasks
        (id, short_code, official_chat_id, link, reference_text, required_count, deadline, status, created_at, close_reason)
       VALUES (?, ?, 'off', 'https://x', 'cap', 1, 1, ?, 1, ?)`
    );
    insertTask.run('quota', 'AAA111', 'completed', null);
    insertTask.run('dong', 'BBB222', 'completed', 'dong');
    insertTask.run('huy', 'CCC333', 'cancelled', 'huy');
    insertTask.run('stale', 'DDD444', 'cancelled', 'stale');
    insertTask.run('open', 'EEE555', 'collecting', null);

    const summary = buildHistorySummary(db, config);

    expect(summary.schedules.total).toBe(4);
    expect(summary.schedules.success).toBe(3);
    expect(summary.schedules.failure).toBe(1);
    expect(summary.schedules.successRate).toBe(75);
    expect(summary.schedules.squads).toEqual([
      { key: 'main', label: 'Tiểu đội 2', total: 2, success: 1 },
      { key: 'culi', label: 'Tiểu đội culi', total: 1, success: 1 },
      { key: 'other', label: 'Khác', total: 1, success: 1 },
    ]);
    expect(summary.patrol).toEqual({ reminders: 3, schedulesSent: 2 });
    expect(summary.taskproof).toEqual({ success: 1, dong: 1, huy: 2 });
    db.close();
  });

  it('returns zeros when patrol and task tables are absent', () => {
    const db = new Database(':memory:');
    initTables(db);
    const summary = buildHistorySummary(db, { squads: {}, schedules: [] });
    expect(summary.schedules.total).toBe(0);
    expect(summary.schedules.successRate).toBeNull();
    expect(summary.patrol).toEqual({ reminders: 0, schedulesSent: 0 });
    expect(summary.taskproof).toEqual({ success: 0, dong: 0, huy: 0 });
    db.close();
  });

  it('pages each history at 30 rows and splits the three feeds', () => {
    const db = new Database(':memory:');
    initTables(db);
    initPatrolTables(db);
    initTaskproofTables(db);

    for (let i = 0; i < 31; i += 1) record(db, 'main_duty', i === 0 ? 'failure' : 'success');
    record(db, 'patrol_summary', 'success');
    db.prepare(
      `INSERT INTO patrol_daily_status
        (date, group_id, sender_id, leader_user_id, reminder_count, created_at, updated_at)
       VALUES ('03/12/2026', 'g', 's', 'l', 2, '2026-12-03T06:00:00.000Z', '2026-12-03T06:30:00.000Z')`
    ).run();
    db.prepare(
      `INSERT INTO patrol_summary_status (date, summary_sent, sent_at, created_at, updated_at)
       VALUES ('02/12/2026', 1, '2026-12-02T08:00:00.000Z', 't', 't')`
    ).run();

    const insertTask = db.prepare(
      `INSERT INTO tasks
        (id, short_code, official_chat_id, link, reference_text, required_count, deadline, status, created_at, reported_at, close_reason)
       VALUES (?, ?, 'off', 'https://x', ?, 1, 1, ?, ?, ?, ?)`
    );
    insertTask.run('quota', 'AAA111', 'bài đủ', 'completed', 1000, null, null);
    insertTask.run('dong', 'BBB222', 'đóng tay', 'completed', 2000, 5000, 'dong');
    insertTask.run('huy', 'CCC333', 'hủy', 'cancelled', 3000, null, 'huy');
    insertTask.run('open', 'DDD444', 'đang mở', 'collecting', 9000, null, null);

    const first = listHistoryEntries(db, config, 'schedule', 1);
    const second = listHistoryEntries(db, config, 'schedule', 2);
    expect(first.pageSize).toBe(30);
    expect(first.total).toBe(31);
    expect(first.entries).toHaveLength(30);
    expect(first.entries.every((entry) => entry.title === 'Trực')).toBe(true);
    expect(second.entries).toHaveLength(1);
    expect(second.entries[0].result).toBe('failure');

    const patrol = listHistoryEntries(db, config, 'patrol', 1);
    expect(patrol.entries.map((entry) => entry.result)).toEqual(['reminder', 'success', 'success']);
    expect(patrol.entries[0].detail).toContain('2 lần nhắc');
    expect(patrol.entries[1].title).toBe('Báo cáo hai trụ sở');

    const tasks = listHistoryEntries(db, config, 'taskproof', 1);
    expect(tasks.total).toBe(3);
    expect(tasks.entries.map((entry) => entry.result)).toEqual(['dong', 'huy', 'quota']);
    expect(tasks.entries.map((entry) => entry.title)).toEqual(['BBB222', 'CCC333', 'AAA111']);
    db.close();
  });
});
