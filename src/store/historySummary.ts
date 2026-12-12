/**
 * Tổng hợp nhật ký gửi cho tab Nhật ký.
 * Lịch: send_history (tối đa 500 dòng còn lưu), trừ lịch tuần tra.
 * Tuần tra: số lần nhắc còn trong bảng ngày + lần gửi lịch thành công.
 * Minh chứng: task đã đóng. completed không có close_reason tính là đủ việc.
 */

import type Database from 'better-sqlite3';
import type { AppConfig } from '../types';

export interface HistorySquadStat {
  key: string;
  label: string;
  total: number;
  success: number;
}

export interface HistorySummary {
  schedules: {
    total: number;
    success: number;
    failure: number;
    successRate: number | null;
    squads: HistorySquadStat[];
  };
  patrol: {
    reminders: number;
    schedulesSent: number;
  };
  taskproof: {
    success: number;
    dong: number;
    huy: number;
  };
}

interface CountRow {
  n: number | null;
}

interface ScheduleCountRow {
  schedule_key: string;
  result: string;
  n: number;
}

function tableExists(database: Database.Database, name: string): boolean {
  const row = database
    .prepare(`SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = ?`)
    .get(name) as { ok: number } | undefined;
  return Boolean(row);
}

function columnExists(database: Database.Database, table: string, column: string): boolean {
  if (!tableExists(database, table)) return false;
  const cols = database.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
  return cols.some((col) => col.name === column);
}

function countOf(database: Database.Database, sql: string): number {
  const row = database.prepare(sql).get() as CountRow | undefined;
  return Number(row?.n || 0);
}

export const HISTORY_PAGE_SIZE = 30;

export type HistoryListKind = 'schedule' | 'patrol' | 'taskproof';

export interface HistoryListEntry {
  id: string;
  at: string | null;
  title: string;
  detail: string;
  result: 'success' | 'failure' | 'reminder' | 'quota' | 'dong' | 'huy';
}

export interface HistoryListPage {
  kind: HistoryListKind;
  page: number;
  pageSize: number;
  total: number;
  entries: HistoryListEntry[];
}

function patrolKeyList(config: Pick<AppConfig, 'schedules'>): string[] {
  const keys = config.schedules
    .filter((schedule) => schedule.type === 'gate_duty_patrol_only' || schedule.key === 'patrol_summary')
    .map((schedule) => schedule.key);
  if (!keys.includes('patrol_summary')) keys.push('patrol_summary');
  return keys;
}

function scheduleLabel(config: Pick<AppConfig, 'schedules'>, key: string): string {
  return config.schedules.find((schedule) => schedule.key === key)?.label || key;
}

function pageWindow(page: number): { page: number; offset: number } {
  const safePage = Number.isFinite(page) && page > 0 ? Math.floor(page) : 1;
  return { page: safePage, offset: (safePage - 1) * HISTORY_PAGE_SIZE };
}

function clipDetail(value: string): string {
  const text = value.replace(/\s+/g, ' ').trim();
  if (text.length <= 120) return text;
  return text.slice(0, 117) + '…';
}

export function buildHistorySummary(
  database: Database.Database,
  config: Pick<AppConfig, 'squads' | 'schedules'>
): HistorySummary {
  const patrolKeys = new Set(patrolKeyList(config));

  const squadBySchedule = new Map<string, string>();
  for (const schedule of config.schedules) {
    if (schedule.squad) squadBySchedule.set(schedule.key, schedule.squad);
  }

  const squadStats = new Map<string, HistorySquadStat>();
  for (const [key, squad] of Object.entries(config.squads || {})) {
    squadStats.set(key, {
      key,
      label: squad.display_name || key,
      total: 0,
      success: 0,
    });
  }

  let total = 0;
  let success = 0;
  let failure = 0;
  const other: HistorySquadStat = { key: 'other', label: 'Khác', total: 0, success: 0 };

  if (tableExists(database, 'send_history')) {
    const rows = database
      .prepare(
        `SELECT schedule_key, result, COUNT(*) AS n
         FROM send_history
         GROUP BY schedule_key, result`
      )
      .all() as ScheduleCountRow[];

    for (const row of rows) {
      if (patrolKeys.has(row.schedule_key)) continue;
      const n = Number(row.n || 0);
      if (!n) continue;
      total += n;
      const isSuccess = row.result === 'success';
      if (isSuccess) success += n;
      else failure += n;

      const squadKey = squadBySchedule.get(row.schedule_key);
      const bucket = squadKey ? squadStats.get(squadKey) : undefined;
      if (bucket) {
        bucket.total += n;
        if (isSuccess) bucket.success += n;
      } else if (squadKey) {
        const created = squadStats.get(squadKey) || {
          key: squadKey,
          label: squadKey,
          total: 0,
          success: 0,
        };
        created.total += n;
        if (isSuccess) created.success += n;
        squadStats.set(squadKey, created);
      } else {
        other.total += n;
        if (isSuccess) other.success += n;
      }
    }
  }

  const squads = [...squadStats.values()];
  if (other.total > 0) squads.push(other);

  let reminders = 0;
  let schedulesSent = 0;
  if (tableExists(database, 'patrol_daily_status')) {
    reminders += countOf(
      database,
      `SELECT COALESCE(SUM(reminder_count), 0) AS n FROM patrol_daily_status`
    );
  }
  if (tableExists(database, 'patrol_reporter_status')) {
    reminders += countOf(
      database,
      `SELECT COALESCE(SUM(reminder_count), 0) AS n FROM patrol_reporter_status`
    );
  }
  if (tableExists(database, 'send_history')) {
    const keys = [...patrolKeys];
    const placeholders = keys.map(() => '?').join(', ');
    const row = database
      .prepare(
        `SELECT COUNT(*) AS n FROM send_history
         WHERE result = 'success' AND schedule_key IN (${placeholders})`
      )
      .get(...keys) as CountRow | undefined;
    schedulesSent += Number(row?.n || 0);
  }
  if (tableExists(database, 'patrol_summary_status')) {
    schedulesSent += countOf(
      database,
      `SELECT COUNT(*) AS n FROM patrol_summary_status WHERE summary_sent = 1`
    );
  }

  let taskproof = { success: 0, dong: 0, huy: 0 };
  if (tableExists(database, 'tasks')) {
    const hasReason = columnExists(database, 'tasks', 'close_reason');
    const sql = hasReason
      ? `SELECT
           COALESCE(SUM(CASE WHEN status = 'completed' AND COALESCE(close_reason, 'quota') = 'quota' THEN 1 ELSE 0 END), 0) AS success,
           COALESCE(SUM(CASE WHEN status = 'completed' AND close_reason = 'dong' THEN 1 ELSE 0 END), 0) AS dong,
           COALESCE(SUM(CASE WHEN status = 'cancelled' THEN 1 ELSE 0 END), 0) AS huy
         FROM tasks`
      : `SELECT
           COALESCE(SUM(CASE WHEN status = 'completed' THEN 1 ELSE 0 END), 0) AS success,
           0 AS dong,
           COALESCE(SUM(CASE WHEN status = 'cancelled' THEN 1 ELSE 0 END), 0) AS huy
         FROM tasks`;
    const row = database.prepare(sql).get() as
      | { success: number; dong: number; huy: number }
      | undefined;
    taskproof = {
      success: Number(row?.success || 0),
      dong: Number(row?.dong || 0),
      huy: Number(row?.huy || 0),
    };
  }

  return {
    schedules: {
      total,
      success,
      failure,
      successRate: total === 0 ? null : Math.round((success / total) * 100),
      squads,
    },
    patrol: { reminders, schedulesSent },
    taskproof,
  };
}

function listScheduleEntries(
  database: Database.Database,
  config: Pick<AppConfig, 'schedules'>,
  page: number
): HistoryListPage {
  const keys = patrolKeyList(config);
  const placeholders = keys.map(() => '?').join(', ');
  const where = `schedule_key NOT IN (${placeholders})`;
  const total = tableExists(database, 'send_history')
    ? Number(
        (
          database
            .prepare(`SELECT COUNT(*) AS n FROM send_history WHERE ${where}`)
            .get(...keys) as CountRow | undefined
        )?.n || 0
      )
    : 0;
  const window = pageWindow(page);
  const rows = tableExists(database, 'send_history')
    ? (database
        .prepare(
          `SELECT id, timestamp, schedule_key, chat_id, result, error
           FROM send_history
           WHERE ${where}
           ORDER BY id DESC
           LIMIT ? OFFSET ?`
        )
        .all(...keys, HISTORY_PAGE_SIZE, window.offset) as Array<{
        id: number;
        timestamp: string;
        schedule_key: string;
        chat_id: string;
        result: string;
        error: string | null;
      }>)
    : [];
  return {
    kind: 'schedule',
    page: window.page,
    pageSize: HISTORY_PAGE_SIZE,
    total,
    entries: rows.map((row) => ({
      id: `send-${row.id}`,
      at: row.timestamp,
      title: scheduleLabel(config, row.schedule_key),
      detail: clipDetail(row.result === 'failure' && row.error ? row.error : row.chat_id || ''),
      result: row.result === 'failure' ? 'failure' : 'success',
    })),
  };
}

function listPatrolEntries(
  database: Database.Database,
  config: Pick<AppConfig, 'schedules'>,
  page: number
): HistoryListPage {
  const events: Array<HistoryListEntry & { sort: number }> = [];
  const keys = patrolKeyList(config);
  if (tableExists(database, 'send_history')) {
    const placeholders = keys.map(() => '?').join(', ');
    const rows = database
      .prepare(
        `SELECT id, timestamp, schedule_key, chat_id, result, error
         FROM send_history
         WHERE schedule_key IN (${placeholders})`
      )
      .all(...keys) as Array<{
      id: number;
      timestamp: string;
      schedule_key: string;
      chat_id: string;
      result: string;
      error: string | null;
    }>;
    for (const row of rows) {
      events.push({
        id: `send-${row.id}`,
        at: row.timestamp,
        title: scheduleLabel(config, row.schedule_key),
        detail: clipDetail(row.result === 'failure' && row.error ? row.error : row.chat_id || ''),
        result: row.result === 'failure' ? 'failure' : 'success',
        sort: Date.parse(row.timestamp) || 0,
      });
    }
  }

  const siteNames = new Map<string, string>();
  if (tableExists(database, 'patrol_site_configs')) {
    const sites = database
      .prepare(`SELECT site_key, display_name FROM patrol_site_configs`)
      .all() as Array<{ site_key: string; display_name: string }>;
    for (const site of sites) siteNames.set(site.site_key, site.display_name);
  }

  if (tableExists(database, 'patrol_daily_status')) {
    const rows = database
      .prepare(
        `SELECT id, date, site_key, reminder_count, updated_at
         FROM patrol_daily_status
         WHERE reminder_count > 0`
      )
      .all() as Array<{
      id: number;
      date: string;
      site_key: string;
      reminder_count: number;
      updated_at: string | null;
    }>;
    for (const row of rows) {
      events.push({
        id: `remind-site-${row.id}`,
        at: row.updated_at,
        title: siteNames.get(row.site_key) || row.site_key,
        detail: `${row.date} · ${row.reminder_count} lần nhắc`,
        result: 'reminder',
        sort: Date.parse(row.updated_at || '') || 0,
      });
    }
  }

  if (tableExists(database, 'patrol_reporter_status')) {
    const rows = database
      .prepare(
        `SELECT id, date, site_key, reporter_user_id, reminder_count, updated_at
         FROM patrol_reporter_status
         WHERE reminder_count > 0`
      )
      .all() as Array<{
      id: number;
      date: string;
      site_key: string;
      reporter_user_id: string;
      reminder_count: number;
      updated_at: string | null;
    }>;
    for (const row of rows) {
      const site = siteNames.get(row.site_key) || row.site_key;
      events.push({
        id: `remind-reporter-${row.id}`,
        at: row.updated_at,
        title: site,
        detail: `${row.date} · ${row.reporter_user_id} · ${row.reminder_count} lần nhắc`,
        result: 'reminder',
        sort: Date.parse(row.updated_at || '') || 0,
      });
    }
  }

  if (tableExists(database, 'patrol_summary_status')) {
    const rows = database
      .prepare(
        `SELECT date, sent_at FROM patrol_summary_status WHERE summary_sent = 1`
      )
      .all() as Array<{ date: string; sent_at: string | null }>;
    for (const row of rows) {
      events.push({
        id: `summary-${row.date}`,
        at: row.sent_at,
        title: 'Báo cáo hai trụ sở',
        detail: row.date,
        result: 'success',
        sort: Date.parse(row.sent_at || '') || 0,
      });
    }
  }

  events.sort((a, b) => b.sort - a.sort || b.id.localeCompare(a.id));
  const window = pageWindow(page);
  return {
    kind: 'patrol',
    page: window.page,
    pageSize: HISTORY_PAGE_SIZE,
    total: events.length,
    entries: events.slice(window.offset, window.offset + HISTORY_PAGE_SIZE).map((event) => ({
      id: event.id,
      at: event.at,
      title: event.title,
      detail: event.detail,
      result: event.result,
    })),
  };
}

function listTaskproofEntries(
  database: Database.Database,
  page: number
): HistoryListPage {
  if (!tableExists(database, 'tasks')) {
    return { kind: 'taskproof', page: 1, pageSize: HISTORY_PAGE_SIZE, total: 0, entries: [] };
  }
  const hasReason = columnExists(database, 'tasks', 'close_reason');
  const total = countOf(
    database,
    `SELECT COUNT(*) AS n FROM tasks WHERE status IN ('completed', 'cancelled')`
  );
  const window = pageWindow(page);
  const reasonColumn = hasReason ? 'close_reason' : 'NULL AS close_reason';
  const rows = database
    .prepare(
      `SELECT short_code, status, ${reasonColumn}, created_at, reported_at, reference_text
       FROM tasks
       WHERE status IN ('completed', 'cancelled')
       ORDER BY COALESCE(reported_at, created_at) DESC, short_code DESC
       LIMIT ? OFFSET ?`
    )
    .all(HISTORY_PAGE_SIZE, window.offset) as Array<{
    short_code: string;
    status: string;
    close_reason: string | null;
    created_at: number;
    reported_at: number | null;
    reference_text: string;
  }>;
  return {
    kind: 'taskproof',
    page: window.page,
    pageSize: HISTORY_PAGE_SIZE,
    total,
    entries: rows.map((row) => {
      const when = row.reported_at || row.created_at;
      let result: HistoryListEntry['result'] = 'quota';
      if (row.status === 'cancelled') result = 'huy';
      else if (row.close_reason === 'dong') result = 'dong';
      return {
        id: row.short_code,
        at: Number.isFinite(when) ? new Date(when).toISOString() : null,
        title: row.short_code,
        detail: clipDetail(row.reference_text || ''),
        result,
      };
    }),
  };
}

export function listHistoryEntries(
  database: Database.Database,
  config: Pick<AppConfig, 'squads' | 'schedules'>,
  kind: HistoryListKind,
  page: number
): HistoryListPage {
  if (kind === 'schedule') return listScheduleEntries(database, config, page);
  if (kind === 'patrol') return listPatrolEntries(database, config, page);
  return listTaskproofEntries(database, page);
}
