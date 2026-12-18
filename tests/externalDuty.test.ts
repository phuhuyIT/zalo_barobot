import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import express from 'express';
import { Server } from 'http';
import Database from 'better-sqlite3';
import { webRouter } from '../src/channels/web';
import * as storeModule from '../src/store';
import * as configModule from '../src/config';
import * as sheetsClient from '../src/sheets/sheetsClient';
import { ZaloClient } from '../src/core/zaloClient';
import { sendSchedule } from '../src/core/sendSchedule';
import { parseDoiMessage } from '../src/externalDuty/parser';
import { findChoColumns, matchShiftColumn, readShiftColumns } from '../src/externalDuty/columns';
import { dutyDateForSquad, isGateSatisfied, prepareDutyFromRows } from '../src/externalDuty/prepare';
import { buildPartnerNotice, handleDoiCommand, renderAlertPreview } from '../src/externalDuty/service';
import { runExternalDutyReminders, sendPartnerAlertNow } from '../src/externalDuty/reminders';
import {
  getExternalDutyConfig,
  getPendingChanges,
  listExternalDutyReports,
  saveExternalDutyConfig,
  saveExternalDutyReport,
  savePendingChanges,
  saveReminderMark,
} from '../src/externalDuty/repository';
import { toSheetWriteError } from '../src/sheets/sheetsClient';

const mainSheet = [
  ['Đơn vị: Tiểu đội 2'],
  ['Thứ', 'Ngày', 'Ca 1 (05:30 - 06:00)', 'Ca 2 (06:00 - 07:00)', 'Ca 3 (11h30 - 13h30)', 'Đi tuần', '', 'Nghỉ trực'],
  ['', '', '', '', '', 'Ca 1', 'Ca 2', ''],
  ['Thứ Ba', '02/09/2026', 'Lương Văn Tài', 'Nguyễn Kiến Quốc', 'Chờ', 'Phạm Hoàng Phúc', 'Phạm Hữu Luân', '-'],
];

const culiSheet = [
  ['Đơn vị: Tiểu đội culi'],
  ['Ngày', 'Ca 1 (23h - 1h)', 'Ca 2 (1h - 2h15)', 'Ca 3 (2h15 - 3h15)', 'Ca 4 (3h15 - 4h15)', 'Ca 5 (4h15-5h30)', 'Nghỉ trực'],
  ['01/09/2026', 'Nguyễn Phúc Nhật Quang', 'Nguyễn Trần Quốc Bảo', 'Bùi Thanh Lộc', 'Chờ', 'Nguyễn Kiến Quốc', '-'],
];

const multiPostMainSheet = [
  ['Đơn vị: Tiểu đội 2 - Trung đội 1'],
  [
    'Thứ ',
    'Ngày',
    'Ca 1 (7h-11h30)',
    '',
    '',
    'Ca 2 (11h30-1h30)',
    '',
    'Ca 3 (1h30-18h)',
    '',
    '',
    'Ca 4 (18h-6h)',
    '',
    'Đi tuần',
    'Ghi chú',
  ],
  ['', '', '1', '2', '3', '1', '2', '1', '2', '3', '1', '2'],
  [
    'Thứ 3',
    '01/12/2026',
    'Lê Hoàng Vũ',
    'Đặng Hoàng Hảo',
    'Nguyễn Lê Minh Quyền',
    'Bùi Nguyễn Đăng Khoa',
    'Chờ',
    'Lê Hoàng Vũ',
    'Đặng Hoàng Hảo',
    'Nguyễn Lê Minh Quyền',
    'Phạm Hữu Luân',
    'Đặng Lưu Trung Hiếu',
    'Phạm Hoàng Phúc',
  ],
];

function baseConfig() {
  return {
    partnerLeaderUserId: 'leader_1',
    extraEditorIds: [] as string[],
    partnerChatId: '',
    aliasMain: 'a2',
    aliasCuli: 'culi',
    reminderTimes: ['17:00', '17:45'],
    maxReminders: 2,
  };
}

describe('doi parser and sheet slots', () => {
  const config = baseConfig();

  it('turns a Sheets 403 into an Editor permission error', () => {
    expect(toSheetWriteError({ code: 403 }, 'Tab_Main', 'E4').message).toContain('Editor');
  });

  it('hides the raw Google error on other write failures', () => {
    const error = toSheetWriteError(new Error('token ya29.secret'), 'Tab_Main', 'E4');
    expect(error.message).toBe('Không ghi được Google Sheet. Thử lại sau.');
    expect(error.message).not.toContain('ya29');
  });

  it('parses one or many names and treats ca2 like Ca 2', () => {
    const parsed = parseDoiMessage(
      'a2 ca2 Lê Hoàng Vũ, Phạm Hữu Luân\nculi ca4 Nguyễn Chí Khang',
      config
    );
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.lines[0]).toMatchObject({
      squad: 'main',
      shiftQuery: 'ca 2',
      names: ['Lê Hoàng Vũ', 'Phạm Hữu Luân'],
    });
    expect(parsed.lines[1]).toMatchObject({
      squad: 'culi',
      names: ['Nguyễn Chí Khang'],
    });
  });

  it('replaces an alias with the standard roster name and rejects an unknown person', () => {
    const roster = [
      { id: 1, fullName: 'Lê Hoàng Vũ', aliases: ['Vu', 'Vũ', 'Hoàng Vũ'], createdAt: '' },
      { id: 2, fullName: 'Phạm Hữu Luân', aliases: ['Luan', 'Luân'], createdAt: '' },
    ];
    const parsed = parseDoiMessage('a2 ca2 vu, Luan', config, roster);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.lines[0].names).toEqual(['Lê Hoàng Vũ', 'Phạm Hữu Luân']);

    const missing = parseDoiMessage('a2 ca3 Nguoi Khong Co', config, roster);
    expect(missing.ok).toBe(false);
    if (missing.ok) return;
    expect(missing.error).toContain('Không tìm thấy thành viên');
    expect(missing.error).toContain('nguoi khong co');

    const spaced = parseDoiMessage('culi ca4 Vu Luan', config, roster);
    expect(spaced.ok).toBe(true);
    if (!spaced.ok) return;
    expect(spaced.lines[0].names).toEqual(['Phạm Hữu Luân', 'Lê Hoàng Vũ']);

    const cleared = parseDoiMessage('a2 ca1 0', config, roster);
    expect(cleared.ok).toBe(true);
    if (!cleared.ok) return;
    expect(cleared.lines[0].cleared).toBe(true);
  });

  it('rejects an unknown squad and an empty name list', () => {
    expect(parseDoiMessage('td3 ca1 A', config).ok).toBe(false);
    expect(parseDoiMessage('a2 ca1', config).ok).toBe(false);
  });

  it('rejects a name that is too long', () => {
    const parsed = parseDoiMessage(`a2 ca1 ${'A'.repeat(81)}`, config);
    expect(parsed.ok).toBe(false);
    if (parsed.ok) return;
    expect(parsed.error).toContain('Tên quá dài');
  });

  it('finds the single empty culi ca and ignores Nghỉ trực', () => {
    const read = readShiftColumns(culiSheet, 'single_row', '01/09/2026');
    const open = findChoColumns(read.columns);
    expect(open.map((col) => col.name)).toEqual(['Ca 4 (3h15 - 4h15)']);
  });

  it('matches Ca 2 on the main sheet and not the patrol sub-column', () => {
    const read = readShiftColumns(mainSheet, 'two_row_merged', '02/09/2026');
    const gate = matchShiftColumn(read.columns, 'ca2');
    const patrol = matchShiftColumn(read.columns, 'tuan ca 2');
    expect(gate.ok && gate.column.name).toBe('Ca 2 (06:00 - 07:00)');
    expect(patrol.ok && patrol.column.name).toBe('Đi tuần - Ca 2');
  });

  it('binds a Tuesday afternoon report to Wednesday gate and Tuesday night culi', () => {
    const tuesday = new Date(2026, 8, 1, 15, 0);
    expect(dutyDateForSquad('main', tuesday)).toBe('02/09/2026');
    expect(dutyDateForSquad('culi', tuesday)).toBe('01/09/2026');
  });

  it('a two-name Ca 2 edit does not satisfy the Ca 3 wait', () => {
    expect(
      isGateSatisfied([
        {
          date: '02/09/2026',
          squad: 'main',
          shiftKey: 'Ca 2 (06:00 - 07:00)',
          shiftLabel: 'Ca 2 (06:00 - 07:00)',
          names: ['Lê Hoàng Vũ', 'Phạm Hữu Luân'],
          cleared: false,
          rawMessage: '',
          messageId: '',
          senderId: 'leader_1',
          submittedAt: '',
        },
      ])
    ).toBe(false);
  });

  it('holds main until Ca 3 is named, then replaces only that shift', () => {
    const waiting = prepareDutyFromRows({
      squad: 'main',
      headerStyle: 'two_row_merged',
      rows: mainSheet,
      lookupDate: '02/09/2026',
      reports: [],
      partnerChatId: 'partner_chat',
      isOvernight: false,
    });
    expect(waiting.held).toBe(true);

    const ready = prepareDutyFromRows({
      squad: 'main',
      headerStyle: 'two_row_merged',
      rows: mainSheet,
      lookupDate: '02/09/2026',
      reports: [
        {
          date: '02/09/2026',
          squad: 'main',
          shiftKey: 'Ca 3 (11h30 - 13h30)',
          shiftLabel: 'Ca 3 (11h30 - 13h30)',
          names: ['Nguyễn Văn A'],
          cleared: false,
          rawMessage: '',
          messageId: '',
          senderId: 'leader_1',
          submittedAt: '',
        },
        {
          date: '02/09/2026',
          squad: 'main',
          shiftKey: 'Ca 2 (06:00 - 07:00)',
          shiftLabel: 'Ca 2 (06:00 - 07:00)',
          names: ['Lê Hoàng Vũ', 'Phạm Hữu Luân'],
          cleared: false,
          rawMessage: '',
          messageId: '',
          senderId: 'leader_1',
          submittedAt: '',
        },
      ],
      partnerChatId: 'partner_chat',
      isOvernight: false,
    });
    expect(ready.held).toBe(false);
    const byName = Object.fromEntries((ready.duty?.tasks || []).map((task) => [task.taskName, task.assignee]));
    expect(byName['Ca 3 (11h30 - 13h30)']).toBe('Nguyễn Văn A');
    expect(byName['Ca 2 (06:00 - 07:00)']).toBe('Lê Hoàng Vũ, Phạm Hữu Luân');
    expect(byName['Ca 1 (05:30 - 06:00)']).toBe('Lương Văn Tài');
    expect(byName['Đi tuần - Ca 1']).toBe('Phạm Hoàng Phúc');
  });

  it('does not send when two culi ca cells are empty', () => {
    const doubled = culiSheet.map((row) => [...row]);
    doubled[2][2] = 'Chờ';
    const prepared = prepareDutyFromRows({
      squad: 'culi',
      headerStyle: 'single_row',
      rows: doubled,
      lookupDate: '01/09/2026',
      reports: [],
      partnerChatId: 'partner_chat',
      isOvernight: true,
    });
    expect(prepared.held).toBe(true);
    expect(prepared.holdReason).toContain('Ca 2');
    expect(prepared.holdReason).toContain('Ca 4');
  });

  it('does not wait on culi when every ca already has a name', () => {
    const filled = culiSheet.map((row) => [...row]);
    filled[2][4] = 'Hồ Nguyễn Thanh Tùng';
    const prepared = prepareDutyFromRows({
      squad: 'culi',
      headerStyle: 'single_row',
      rows: filled,
      lookupDate: '01/09/2026',
      reports: [],
      partnerChatId: 'partner_chat',
      isOvernight: true,
    });
    expect(prepared.held).toBe(false);
    expect(prepared.includePartner).toBe(false);
  });

  it('detects Chờ in multi-slot two_row_merged columns while ignoring Đi tuần sub-columns', () => {
    const read = readShiftColumns(multiPostMainSheet, 'two_row_merged', '01/12/2026');
    const open = findChoColumns(read.columns);
    expect(open.map((col) => ({ name: col.name, caNumber: col.caNumber, colIndex: col.colIndex }))).toEqual([
      { name: 'Ca 2 (11h30-1h30) - 2', caNumber: 2, colIndex: 6 },
    ]);

    const patrolCho = mainSheet.map((row) => [...row]);
    patrolCho[3][5] = 'Chờ';
    const mainRead = readShiftColumns(patrolCho, 'two_row_merged', '02/09/2026');
    expect(findChoColumns(mainRead.columns).map((col) => col.name)).toEqual(['Ca 3 (11h30 - 13h30)']);
  });

  it('parses explicit sub-slot commands and keeps ca2 0 clearing', () => {
    const dash = parseDoiMessage('a2 ca2-2 Lê Hoàng Vũ', config);
    expect(dash.ok).toBe(true);
    if (dash.ok) {
      expect(dash.lines[0]).toMatchObject({ squad: 'main', shiftQuery: 'ca 2-2', names: ['Lê Hoàng Vũ'], cleared: false });
    }

    const dot = parseDoiMessage('a2 ca2.2 Lê Hoàng Vũ', config);
    expect(dot.ok).toBe(true);
    if (dot.ok) {
      expect(dot.lines[0]).toMatchObject({ squad: 'main', shiftQuery: 'ca 2-2', names: ['Lê Hoàng Vũ'], cleared: false });
    }

    const slash = parseDoiMessage('a2 ca2/2 0', config);
    expect(slash.ok).toBe(true);
    if (slash.ok) {
      expect(slash.lines[0]).toMatchObject({ squad: 'main', shiftQuery: 'ca 2-2', names: [], cleared: true });
    }

    const plainClear = parseDoiMessage('a2 ca2 0', config);
    expect(plainClear.ok).toBe(true);
    if (plainClear.ok) {
      expect(plainClear.lines[0]).toMatchObject({ squad: 'main', shiftQuery: 'ca 2', names: [], cleared: true });
    }
  });

  it('matches explicit sub-slots and auto-selects a unique Chờ sub-slot', () => {
    const read = readShiftColumns(multiPostMainSheet, 'two_row_merged', '01/12/2026');
    const sub2 = matchShiftColumn(read.columns, 'ca 2-2');
    const sub1 = matchShiftColumn(read.columns, 'ca 2-1');
    const sub3 = matchShiftColumn(read.columns, 'ca 2-3');
    expect(sub2.ok && sub2.column.name).toBe('Ca 2 (11h30-1h30) - 2');
    expect(sub1.ok && sub1.column.name).toBe('Ca 2 (11h30-1h30) - 1');
    expect(sub3).toEqual({ ok: false, reason: 'none' });

    const autoCho = matchShiftColumn(read.columns, 'ca 2');
    expect(autoCho.ok && autoCho.column.name).toBe('Ca 2 (11h30-1h30) - 2');

    const twoCho = multiPostMainSheet.map((row) => [...row]);
    twoCho[3][5] = 'Chờ';
    const twoChoRead = readShiftColumns(twoCho, 'two_row_merged', '01/12/2026');
    expect(matchShiftColumn(twoChoRead.columns, 'ca 2')).toEqual({ ok: false, reason: 'many' });

    const bothFilled = multiPostMainSheet.map((row) => [...row]);
    bothFilled[3][6] = 'Nguyễn Văn A';
    const filledRead = readShiftColumns(bothFilled, 'two_row_merged', '01/12/2026');
    expect(matchShiftColumn(filledRead.columns, 'ca 2')).toEqual({ ok: false, reason: 'many' });
  });

  it('holds multi-slot main schedule while a sub-slot is Chờ, then releases after report', () => {
    const held = prepareDutyFromRows({
      squad: 'main',
      headerStyle: 'two_row_merged',
      rows: multiPostMainSheet,
      lookupDate: '01/12/2026',
      reports: [],
      partnerChatId: 'partner_chat',
      isOvernight: false,
    });
    expect(held.held).toBe(true);
    expect(held.holdReason).toContain('Ca 2 (11h30-1h30) - 2');

    const ready = prepareDutyFromRows({
      squad: 'main',
      headerStyle: 'two_row_merged',
      rows: multiPostMainSheet,
      lookupDate: '01/12/2026',
      reports: [
        {
          date: '01/12/2026',
          squad: 'main',
          shiftKey: 'Ca 2 (11h30-1h30) - 2',
          shiftLabel: 'Ca 2 (11h30-1h30) - 2',
          names: ['Nguyễn Văn A'],
          cleared: false,
          rawMessage: '',
          messageId: '',
          senderId: 'leader_1',
          submittedAt: '',
        },
      ],
      partnerChatId: 'partner_chat',
      isOvernight: false,
    });
    expect(ready.held).toBe(false);
    const byName = Object.fromEntries((ready.duty?.tasks || []).map((task) => [task.taskName, task.assignee]));
    expect(byName['Ca 2 (11h30-1h30) - 1']).toBe('Bùi Nguyễn Đăng Khoa');
    expect(byName['Ca 2 (11h30-1h30) - 2']).toBe('Nguyễn Văn A');
  });
});

describe('doi command, reminder, and send hold', () => {
  let mockDb: Database.Database;

  beforeEach(() => {
    mockDb = new Database(':memory:');
    storeModule.initTables(mockDb);
    storeModule.setDatabase(mockDb);
    delete process.env.PARTNER_LEADER_USER_ID;
    delete process.env.SQUAD_PARTNER_CHAT_ID;
    saveExternalDutyConfig(
      {
        partnerLeaderUserId: 'leader_1',
        extraEditorIds: ['editor_2'],
        partnerChatId: 'partner_chat',
        aliasMain: 'a2',
        aliasCuli: 'culi',
        reminderTimes: ['17:00', '17:45'],
        maxReminders: 2,
      },
      mockDb
    );
    configModule.setConfig({
      squads: {
        main: {
          display_name: 'Tiểu đội 2',
          sheet_tab_gate_duty: 'Tab_Main',
          header_style: 'two_row_merged',
          overnight: false,
          send_next_day: true,
          next_day_cutover_time: '20:00',
        },
        culi: {
          display_name: 'Tiểu đội culi',
          sheet_tab_gate_duty: 'Tab_Culi',
          header_style: 'single_row',
          overnight: true,
          cutover_time: '05:30',
        },
      },
      recipients: {
        squad_main: 'chat_main',
        squad_culi: 'chat_culi',
        squad_partner: 'partner_chat',
        admin: 'chat_admin',
      },
      schedules: [
        {
          key: 'main_duty',
          label: 'Lịch trực cổng Tiểu đội 2',
          squad: 'main',
          type: 'gate_duty',
          recipients: ['squad_main'],
          auto_send_time: '20:00',
          enabled: true,
        },
        {
          key: 'culi_duty',
          label: 'Lịch trực cổng Tiểu đội culi',
          squad: 'culi',
          type: 'gate_duty',
          recipients: ['squad_culi'],
          auto_send_time: '19:30',
          enabled: true,
        },
      ],
      reminders: [],
    });
    process.env.GOOGLE_SHEET_ID = 'sheet';
    vi.spyOn(sheetsClient, 'updateSheetCell').mockResolvedValue();
  });

  afterEach(() => {
    mockDb.close();
    storeModule.setDatabase(null);
    vi.restoreAllMocks();
  });

  it('stores Tuesday 15:00 names on the two different dates and ignores another sender', async () => {
    const zalo = new ZaloClient('token');
    vi.spyOn(zalo, 'sendMessage').mockResolvedValue({ messageId: 'm1', raw: {} });
    const now = new Date(2026, 8, 1, 15, 0);

    const ignored = await handleDoiCommand(
      { text: 'a2 ca3 Người Lạ', chatId: 'stranger', senderId: 'stranger' },
      { now, database: mockDb, zaloClient: zalo, rowsBySquad: { main: mainSheet, culi: culiSheet }, skipSend: true }
    );
    expect(ignored.ignoredReason).toBe('unauthorized_sender');

    const saved = await handleDoiCommand(
      {
        text: 'a2 ca3 Vu\nculi ca4 Loc\na2 ca2 Vu, Luan',
        chatId: 'leader_1',
        senderId: 'leader_1',
        messageId: 'msg_1',
      },
      { now, database: mockDb, zaloClient: zalo, rowsBySquad: { main: mainSheet, culi: culiSheet } }
    );
    expect(saved.success).toBe(true);
    expect(saved.sentScheduleKeys).toEqual([]);
    expect(saved.reply).toContain('Sẽ gửi lúc 20:00');
    expect(saved.reply).toContain('Sẽ gửi lúc 19:30');
    const writes = vi.mocked(sheetsClient.updateSheetCell).mock.calls;
    expect(writes).toEqual([
      ['sheet', 'Tab_Main', 3, 4, 'Lê Hoàng Vũ'],
      ['sheet', 'Tab_Culi', 2, 4, 'Bùi Thanh Lộc'],
    ]);
    expect(listExternalDutyReports('02/09/2026', 'main', mockDb).map((row) => row.shiftLabel)).toEqual([
      'Ca 3 (11h30 - 13h30)',
    ]);
    expect(saved.reply).toContain('Bạn đổi ca 2 a2 từ Nguyễn Kiến Quốc sang Lê Hoàng Vũ, Phạm Hữu Luân phải không');
    expect(listExternalDutyReports('01/09/2026', 'culi', mockDb)[0].names).toEqual(['Bùi Thanh Lộc']);
    expect(saved.reply).toContain('Ca 3 (11h30 - 13h30): Lê Hoàng Vũ');
    expect(saved.reply).toContain('Đã ghi vào Google Sheet');
  });

  it('lists headers when the shift is unknown and does not store it', async () => {
    const zalo = new ZaloClient('token');
    vi.spyOn(zalo, 'sendMessage').mockResolvedValue({ messageId: 'm1', raw: {} });
    const result = await handleDoiCommand(
      { text: 'a2 ca9 Lê Hoàng Vũ', chatId: 'leader_1', senderId: 'leader_1' },
      {
        now: new Date(2026, 8, 1, 15, 0),
        database: mockDb,
        zaloClient: zalo,
        rowsBySquad: { main: mainSheet },
        skipSend: true,
      }
    );
    expect(result.success).toBe(false);
    expect(result.reply).toContain('Ca 1 (05:30 - 06:00)');
    expect(listExternalDutyReports('02/09/2026', 'main', mockDb)).toHaveLength(0);
    expect(sheetsClient.updateSheetCell).not.toHaveBeenCalled();
  });

  it('does not write a name that is missing from the unit roster', async () => {
    const zalo = new ZaloClient('token');
    vi.spyOn(zalo, 'sendMessage').mockResolvedValue({ messageId: 'm1', raw: {} });
    const result = await handleDoiCommand(
      { text: 'a2 ca3 Nguoi Khong Co', chatId: 'leader_1', senderId: 'leader_1' },
      {
        now: new Date(2026, 8, 1, 15, 0),
        database: mockDb,
        zaloClient: zalo,
        rowsBySquad: { main: mainSheet },
        skipSend: true,
      }
    );
    expect(result.success).toBe(false);
    expect(result.reply).toContain('Không tìm thấy thành viên');
    expect(sheetsClient.updateSheetCell).not.toHaveBeenCalled();
    expect(listExternalDutyReports('02/09/2026', 'main', mockDb)).toHaveLength(0);
  });

  it('does not store or send when Google refuses the write', async () => {
    vi.mocked(sheetsClient.updateSheetCell).mockRejectedValue(toSheetWriteError({ code: 403 }, 'Tab_Main', 'E4'));
    const zalo = new ZaloClient('token');
    const sendSpy = vi.spyOn(zalo, 'sendMessage').mockResolvedValue({ messageId: 'm1', raw: {} });
    const result = await handleDoiCommand(
      { text: 'a2 ca3 Lê Hoàng Vũ', chatId: 'leader_1', senderId: 'leader_1', messageId: 'deny_1' },
      {
        now: new Date(2026, 8, 1, 20, 20),
        database: mockDb,
        zaloClient: zalo,
        rowsBySquad: { main: mainSheet },
      }
    );
    expect(result.success).toBe(false);
    expect(result.reply).toContain('Editor');
    expect(listExternalDutyReports('02/09/2026', 'main', mockDb)).toHaveLength(0);
    expect(result.sentScheduleKeys ?? []).toEqual([]);
    expect(sendSpy.mock.calls.some((call) => String(call[1]).includes('📢'))).toBe(false);
  });

  it('respects later and disabled send times for incoming assignments', async () => {
    const zalo = new ZaloClient('token');
    vi.spyOn(zalo, 'sendMessage').mockResolvedValue({ messageId: 'm', raw: {} });
    storeModule.saveRuntimeConfigOverride('main_duty', { auto_send_time: '21:15' }, mockDb);
    storeModule.saveRuntimeConfigOverride('culi_duty', { enabled: false }, mockDb);
    const result = await handleDoiCommand(
      { text: 'a2 ca3 Vu\nculi ca4 Loc', chatId: 'leader_1', senderId: 'leader_1', messageId: 'late' },
      { now: new Date(2026, 8, 1, 20, 15), database: mockDb, zaloClient: zalo,
        rowsBySquad: { main: mainSheet, culi: culiSheet } }
    );
    expect(result.reply).toContain('Sẽ gửi lúc 21:15');
    expect(result.reply).not.toContain('19:30');
    expect(result.sentScheduleKeys).toEqual([]);
  });

  it('does not send at 20:00 without Ca 3, then sends only the configured main group after the late report', async () => {
    vi.spyOn(sheetsClient, 'readSheetTab').mockImplementation(async (_id: string, tab: string) => {
      return tab === 'Tab_Culi' ? culiSheet : mainSheet;
    });
    const zalo = new ZaloClient('token');
    const sendSpy = vi.spyOn(zalo, 'sendMessage').mockResolvedValue({ messageId: 'sent_1', raw: {} });

    const held = await sendSchedule('main_duty', {
      targetDate: '02/09/2026',
      zaloClient: zalo,
      isAutomated: true,
    });
    expect(held.held).toBe(true);
    expect(sendSpy).toHaveBeenCalled();
    const adminWarning = sendSpy.mock.calls.map((call) => String(call[1])).join('\n');
    expect(adminWarning).toContain('Còn ca chưa xếp');
    expect(storeModule.hasSentToday('main_duty', 'chat_main', '02/09/2026', mockDb)).toBe(false);

    sendSpy.mockClear();
    const late = await handleDoiCommand(
      { text: 'a2 ca3 Lê Hoàng Vũ', chatId: 'leader_1', senderId: 'leader_1', messageId: 'late_1' },
      {
        now: new Date(2026, 8, 1, 20, 20),
        database: mockDb,
        zaloClient: zalo,
        rowsBySquad: { main: mainSheet },
      }
    );
    expect(late.sentScheduleKeys).toContain('main_duty');
    const bodies = sendSpy.mock.calls.map((call) => String(call[1]));
    expect(bodies.some((body) => body.includes('Lê Hoàng Vũ'))).toBe(true);
    const chats = sendSpy.mock.calls.map((call) => String(call[0]));
    expect(chats).toContain('chat_main');
    expect(chats).not.toContain('partner_chat');
  });

  it('fills the empty culi cell at 19:30 and leaves a full culi day to the culi group only', async () => {
    const filled = culiSheet.map((row) => [...row]);
    filled[2][4] = 'Hồ Nguyễn Thanh Tùng';
    vi.spyOn(sheetsClient, 'readSheetTab').mockResolvedValue(filled);
    const zalo = new ZaloClient('token');
    const sendSpy = vi.spyOn(zalo, 'sendMessage').mockResolvedValue({ messageId: 'c1', raw: {} });
    const sent = await sendSchedule('culi_duty', {
      targetDate: '01/09/2026',
      zaloClient: zalo,
      isAutomated: true,
    });
    expect(sent.held).toBeFalsy();
    expect(sent.results.map((row) => row.recipientKey)).toEqual(['squad_culi']);
    expect(sendSpy).toHaveBeenCalledTimes(1);
  });

  it('sends culi to the partner group only while that group stays on the schedule', async () => {
    const filled = culiSheet.map((row) => [...row]);
    filled[2][4] = 'Hồ Nguyễn Thanh Tùng';
    vi.spyOn(sheetsClient, 'readSheetTab').mockResolvedValue(filled);
    saveExternalDutyReport(
      {
        date: '01/09/2026',
        squad: 'culi',
        shiftKey: 'Ca 4',
        shiftLabel: 'Ca 4',
        names: ['Hồ Nguyễn Thanh Tùng'],
        cleared: false,
        rawMessage: 'culi ca4',
        messageId: 'rep_1',
        senderId: 'leader_1',
      },
      mockDb
    );
    const zalo = new ZaloClient('token');
    const sendSpy = vi.spyOn(zalo, 'sendMessage').mockResolvedValue({ messageId: 'c2', raw: {} });

    storeModule.saveRuntimeConfigOverride('culi_duty', { recipients: ['squad_culi', 'squad_partner'] }, mockDb);
    const both = await sendSchedule('culi_duty', {
      targetDate: '01/09/2026',
      zaloClient: zalo,
      isAutomated: false,
    });
    expect(both.results.map((row) => row.recipientKey).sort()).toEqual(['squad_culi', 'squad_partner']);

    sendSpy.mockClear();
    storeModule.saveRuntimeConfigOverride('culi_duty', { recipients: ['squad_culi'] }, mockDb);
    const only = await sendSchedule('culi_duty', {
      targetDate: '01/09/2026',
      zaloClient: zalo,
      isAutomated: false,
    });
    expect(only.results.map((row) => row.recipientKey)).toEqual(['squad_culi']);
    expect(sendSpy.mock.calls.map((call) => String(call[0]))).toEqual(['chat_culi']);
  });

  it('reminds the partner leader at 17:00 with copyable doi lines', async () => {
    const zalo = new ZaloClient('token');
    const sendSpy = vi.spyOn(zalo, 'sendMessage').mockResolvedValue({ messageId: 'r1', raw: {} });
    const result = await runExternalDutyReminders(new Date(2026, 8, 1, 17, 0), {
      zaloClient: zalo,
      database: mockDb,
      rowsBySquad: { main: mainSheet, culi: culiSheet },
    });
    expect(result.triggered).toBe(true);
    const notice = String(sendSpy.mock.calls[0][1]);
    expect(sendSpy.mock.calls[0][0]).toBe('leader_1');
    expect(notice).toContain('Ca 3 (11h30 - 13h30) ở tiểu đội 2 đang chưa có người trực');
    expect(notice).toContain('a2 ca3 <tên người trực>');
    expect(notice).toContain('culi ca4 <tên người trực>');
  });

  it('sends the current alert to the partner leader without waiting for 17:00', async () => {
    const zalo = new ZaloClient('token');
    const sendSpy = vi.spyOn(zalo, 'sendMessage').mockResolvedValue({ messageId: 'alert_1', raw: {} });
    const result = await sendPartnerAlertNow({
      zaloClient: zalo,
      database: mockDb,
      now: new Date(2026, 8, 1, 15, 0),
      rowsBySquad: { main: mainSheet, culi: culiSheet },
    });
    expect(result.sent).toBe(true);
    expect(result.leaderId).toBe('leader_1');
    expect(sendSpy).toHaveBeenCalledWith(
      'leader_1',
      expect.stringContaining('a2 ca3 <tên người trực>'),
      expect.objectContaining({
        textStyles: expect.arrayContaining([
          expect.objectContaining({ st: ['b', 'c_db342e'] }),
        ]),
      })
    );
    const styled = String(sendSpy.mock.calls[0][1]);
    const styles = sendSpy.mock.calls[0][2].textStyles as Array<{ start: number; len: number }>;
    const slices = styles.map((style) => styled.slice(style.start, style.start + style.len));
    expect(slices).toContain('Ca 3 (11h30 - 13h30)');
    expect(slices).toContain('tiểu đội 2');
    expect(slices).toContain('a2 ca3 <tên người trực>');
    expect(slices).toContain('tiểu đội culi');
    expect(slices).toContain('culi ca4 <tên người trực>');
  });

  it('asks before replacing a person, and writes only after đúng', async () => {
    const zalo = new ZaloClient('token');
    vi.spyOn(zalo, 'sendMessage').mockResolvedValue({ messageId: 'm', raw: {} });
    const asked = await handleDoiCommand(
      { text: 'a2 ca2 Luân', chatId: 'editor_2', senderId: 'editor_2', messageId: 'ask_1' },
      {
        now: new Date(2026, 8, 1, 15, 0),
        database: mockDb,
        zaloClient: zalo,
        rowsBySquad: { main: mainSheet },
        skipSend: true,
      }
    );
    expect(asked.reply).toContain('Bạn đổi ca 2 a2 từ Nguyễn Kiến Quốc sang Phạm Hữu Luân phải không');
    expect(sheetsClient.updateSheetCell).not.toHaveBeenCalled();

    const declined = await handleDoiCommand(
      { text: 'không', chatId: 'editor_2', senderId: 'editor_2' },
      { now: new Date(2026, 8, 1, 15, 1), database: mockDb, zaloClient: zalo, rowsBySquad: { main: mainSheet }, skipSend: true }
    );
    expect(declined.reply).toContain('Đã giữ nguyên');
    expect(sheetsClient.updateSheetCell).not.toHaveBeenCalled();

    await handleDoiCommand(
      { text: 'a2 ca2 Luân', chatId: 'editor_2', senderId: 'editor_2', messageId: 'ask_2' },
      { now: new Date(2026, 8, 1, 15, 2), database: mockDb, zaloClient: zalo, rowsBySquad: { main: mainSheet }, skipSend: true }
    );
    const accepted = await handleDoiCommand(
      { text: 'đúng', chatId: 'editor_2', senderId: 'editor_2', messageId: 'yes_1' },
      { now: new Date(2026, 8, 1, 15, 3), database: mockDb, zaloClient: zalo, rowsBySquad: { main: mainSheet }, skipSend: true }
    );
    expect(accepted.reply).toContain('Đã đổi ca 2 a2 từ Nguyễn Kiến Quốc sang Phạm Hữu Luân');
    expect(sheetsClient.updateSheetCell).toHaveBeenCalledWith('sheet', 'Tab_Main', 3, 3, 'Phạm Hữu Luân');
  });

  it('does not write a confirmation onto a cell that changed, and keeps that change pending', async () => {
    const zalo = new ZaloClient('token');
    vi.spyOn(zalo, 'sendMessage').mockResolvedValue({ messageId: 'm', raw: {} });
    const now = new Date(2026, 8, 1, 15, 0);
    await handleDoiCommand(
      { text: 'a2 ca2 Luân', chatId: 'leader_1', senderId: 'leader_1', messageId: 'ask_move' },
      { now, database: mockDb, zaloClient: zalo, rowsBySquad: { main: mainSheet }, skipSend: true }
    );
    const changed = mainSheet.map((row) => [...row]);
    changed[3][3] = 'Người Khác';
    const accepted = await handleDoiCommand(
      { text: 'đúng', chatId: 'leader_1', senderId: 'leader_1', messageId: 'yes_move' },
      { now, database: mockDb, zaloClient: zalo, rowsBySquad: { main: changed }, skipSend: true }
    );
    expect(accepted.reply).toContain('Người Khác');
    expect(accepted.reply).toContain('Chưa ghi đè');
    expect(sheetsClient.updateSheetCell).not.toHaveBeenCalled();
    expect(getPendingChanges('leader_1', 'leader_1', mockDb)).toHaveLength(1);
  });

  it('writes a confirmation on the current row when a row was inserted above it', async () => {
    const zalo = new ZaloClient('token');
    vi.spyOn(zalo, 'sendMessage').mockResolvedValue({ messageId: 'm', raw: {} });
    const now = new Date(2026, 8, 1, 15, 0);
    await handleDoiCommand(
      { text: 'a2 ca2 Luân', chatId: 'leader_1', senderId: 'leader_1', messageId: 'ask_shift' },
      { now, database: mockDb, zaloClient: zalo, rowsBySquad: { main: mainSheet }, skipSend: true }
    );
    const shifted = mainSheet.map((row) => [...row]);
    shifted.splice(3, 0, ['', '', '', '', '', '', '', '']);
    const accepted = await handleDoiCommand(
      { text: 'đúng', chatId: 'leader_1', senderId: 'leader_1', messageId: 'yes_shift' },
      { now, database: mockDb, zaloClient: zalo, rowsBySquad: { main: shifted }, skipSend: true }
    );
    expect(sheetsClient.updateSheetCell).toHaveBeenCalledWith('sheet', 'Tab_Main', 4, 3, 'Phạm Hữu Luân');
    expect(getPendingChanges('leader_1', 'leader_1', mockDb)).toHaveLength(0);
    expect(accepted.success).toBe(true);
  });

  it('keeps the failed confirmation when one write in the batch fails', async () => {
    const zalo = new ZaloClient('token');
    vi.spyOn(zalo, 'sendMessage').mockResolvedValue({ messageId: 'm', raw: {} });
    const now = new Date(2026, 8, 1, 15, 0);
    await handleDoiCommand(
      {
        text: 'a2 ca1 Hoang Phuc\na2 ca2 Luan',
        chatId: 'leader_1',
        senderId: 'leader_1',
        messageId: 'ask_batch',
      },
      { now, database: mockDb, zaloClient: zalo, rowsBySquad: { main: mainSheet }, skipSend: true }
    );
    vi.mocked(sheetsClient.updateSheetCell)
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(toSheetWriteError(new Error('backend ya29.secret'), 'Tab_Main', 'D4'));
    const accepted = await handleDoiCommand(
      { text: 'đúng', chatId: 'leader_1', senderId: 'leader_1', messageId: 'yes_batch' },
      { now, database: mockDb, zaloClient: zalo, rowsBySquad: { main: mainSheet }, skipSend: true }
    );
    expect(accepted.reply).toContain('Đã đổi ca 1');
    expect(accepted.reply).toContain('Không ghi được Google Sheet');
    expect(accepted.reply).not.toContain('ya29');
    const pending = getPendingChanges('leader_1', 'leader_1', mockDb);
    expect(pending.map((item) => item.caNumber)).toEqual([2]);
    expect(listExternalDutyReports('02/09/2026', 'main', mockDb).map((row) => row.names[0])).toEqual([
      'Phạm Hoàng Phúc',
    ]);
  });

  it('does not call a sheet read failure fully assigned', async () => {
    const notice = await buildPartnerNotice(new Date(2026, 8, 1, 15, 0), {
      database: mockDb,
      rowsBySquad: { main: [['x']], culi: [['x']] },
    });
    expect(notice.text).not.toContain('Đã xếp đủ');
    expect(notice.text).toContain('Không đọc được lịch tiểu đội 2');
    expect(notice.text).toContain('Không đọc được lịch tiểu đội culi');
    expect(notice.gateMissing).toBe(true);
    expect(notice.culiMissing).toBe(true);
  });

  it('highlights the squad phrase even when the shift header contains it', async () => {
    const tricky = mainSheet.map((row) => [...row]);
    tricky[1][4] = 'Ca 3 tiểu đội 2 (11h30 - 13h30)';
    const filled = culiSheet.map((row) => [...row]);
    filled[2][4] = 'Hồ Nguyễn Thanh Tùng';
    const notice = await buildPartnerNotice(new Date(2026, 8, 1, 15, 0), {
      database: mockDb,
      rowsBySquad: { main: tricky, culi: filled },
    });
    const sorted = [...notice.styles].sort((a, b) => a.start - b.start);
    for (let i = 1; i < sorted.length; i++) {
      expect(sorted[i].start).toBeGreaterThanOrEqual(sorted[i - 1].start + sorted[i - 1].len);
    }
    const slices = sorted.map((style) => notice.text.slice(style.start, style.start + style.len));
    expect(slices).toContain('Ca 3 tiểu đội 2 (11h30 - 13h30)');
    expect(slices).toContain('tiểu đội 2');
    expect(renderAlertPreview(notice.text, notice.styles)).toContain('&lt;tên người trực&gt;');
    expect(renderAlertPreview('<b>x</b>', [])).toBe('&lt;b&gt;x&lt;/b&gt;');
  });

  it('refuses a command that is too long before writing', async () => {
    const zalo = new ZaloClient('token');
    vi.spyOn(zalo, 'sendMessage').mockResolvedValue({ messageId: 'm', raw: {} });
    const result = await handleDoiCommand(
      { text: `a2 ca3 ${'A'.repeat(2000)}`, chatId: 'leader_1', senderId: 'leader_1' },
      {
        now: new Date(2026, 8, 1, 15, 0),
        database: mockDb,
        zaloClient: zalo,
        rowsBySquad: { main: mainSheet },
        skipSend: true,
      }
    );
    expect(result.reply).toBe('Lệnh quá dài.');
    expect(sheetsClient.updateSheetCell).not.toHaveBeenCalled();
  });

  it('waits before sending a second live test alert', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 8, 1, 15, 0, 0));
    try {
      const zalo = new ZaloClient('token');
      const sendSpy = vi.spyOn(zalo, 'sendMessage').mockResolvedValue({ messageId: 'live', raw: {} });
      const first = await sendPartnerAlertNow({
        zaloClient: zalo,
        database: mockDb,
        rowsBySquad: { main: mainSheet, culi: culiSheet },
      });
      const second = await sendPartnerAlertNow({
        zaloClient: zalo,
        database: mockDb,
        rowsBySquad: { main: mainSheet, culi: culiSheet },
      });
      expect(first.sent).toBe(true);
      expect(second.reason).toBe('cooldown');
      expect(sendSpy).toHaveBeenCalledTimes(1);
      vi.advanceTimersByTime(30_000);
      const third = await sendPartnerAlertNow({
        zaloClient: zalo,
        database: mockDb,
        rowsBySquad: { main: mainSheet, culi: culiSheet },
      });
      expect(third.sent).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it('reminds the partner leader for a Chờ sub-slot on the multi-slot main sheet', async () => {
    const culiForNov30 = [
      ['Đơn vị: Tiểu đội culi'],
      ['Ngày', 'Ca 1 (23h - 1h)', 'Ca 2 (1h - 2h15)', 'Ca 3 (2h15 - 3h15)', 'Ca 4 (3h15 - 4h15)', 'Ca 5 (4h15-5h30)', 'Nghỉ trực'],
      ['30/11/2026', 'Nguyễn Phúc Nhật Quang', 'Nguyễn Trần Quốc Bảo', 'Bùi Thanh Lộc', 'Hồ Nguyễn Thanh Tùng', 'Nguyễn Kiến Quốc', '-'],
    ];
    const zalo = new ZaloClient('token');
    const sendSpy = vi.spyOn(zalo, 'sendMessage').mockResolvedValue({ messageId: 'r_multi', raw: {} });
    const result = await runExternalDutyReminders(new Date(2026, 10, 30, 17, 0), {
      zaloClient: zalo,
      database: mockDb,
      rowsBySquad: { main: multiPostMainSheet, culi: culiForNov30 },
    });
    expect(result.triggered).toBe(true);
    const notice = String(sendSpy.mock.calls[0][1]);
    expect(notice).toContain('Ca 2 (11h30-1h30) - 2 ở tiểu đội 2 đang chưa có người trực');
    expect(notice).toContain('a2 ca2-2 <tên người trực>');
  });

  it('handles explicit sub-slot, unique Chờ auto-pick, sub-slot confirm, and ambiguous hints in handleDoiCommand', async () => {
    const zalo = new ZaloClient('token');
    vi.spyOn(zalo, 'sendMessage').mockResolvedValue({ messageId: 'm_multi', raw: {} });
    const now = new Date(2026, 10, 30, 15, 0);

    const explicit = await handleDoiCommand(
      { text: 'a2 ca2-2 Lê Hoàng Vũ', chatId: 'leader_1', senderId: 'leader_1', messageId: 'multi_1' },
      { now, database: mockDb, zaloClient: zalo, rowsBySquad: { main: multiPostMainSheet }, skipSend: true }
    );
    expect(explicit.success).toBe(true);
    expect(sheetsClient.updateSheetCell).toHaveBeenCalledWith('sheet', 'Tab_Main', 3, 6, 'Lê Hoàng Vũ');

    vi.mocked(sheetsClient.updateSheetCell).mockClear();
    const autoPick = await handleDoiCommand(
      { text: 'a2 ca2 Lê Hoàng Vũ', chatId: 'leader_1', senderId: 'leader_1', messageId: 'multi_2' },
      { now, database: mockDb, zaloClient: zalo, rowsBySquad: { main: multiPostMainSheet }, skipSend: true }
    );
    expect(autoPick.success).toBe(true);
    expect(sheetsClient.updateSheetCell).toHaveBeenCalledWith('sheet', 'Tab_Main', 3, 6, 'Lê Hoàng Vũ');

    vi.mocked(sheetsClient.updateSheetCell).mockClear();
    const askReplace = await handleDoiCommand(
      { text: 'a2 ca2-1 Phạm Hữu Luân', chatId: 'leader_1', senderId: 'leader_1', messageId: 'multi_3' },
      { now, database: mockDb, zaloClient: zalo, rowsBySquad: { main: multiPostMainSheet }, skipSend: true }
    );
    expect(askReplace.success).toBe(true);
    expect(askReplace.reply).toContain('Bạn đổi ca 2-1 a2 từ Bùi Nguyễn Đăng Khoa sang Phạm Hữu Luân phải không');
    expect(sheetsClient.updateSheetCell).not.toHaveBeenCalled();

    const confirmReplace = await handleDoiCommand(
      { text: 'đúng', chatId: 'leader_1', senderId: 'leader_1', messageId: 'multi_4' },
      { now, database: mockDb, zaloClient: zalo, rowsBySquad: { main: multiPostMainSheet }, skipSend: true }
    );
    expect(confirmReplace.success).toBe(true);
    expect(confirmReplace.reply).toContain('Đã đổi ca 2-1 a2 từ Bùi Nguyễn Đăng Khoa sang Phạm Hữu Luân');
    expect(sheetsClient.updateSheetCell).toHaveBeenCalledWith('sheet', 'Tab_Main', 3, 5, 'Phạm Hữu Luân');

    vi.mocked(sheetsClient.updateSheetCell).mockClear();
    const bothFilled = multiPostMainSheet.map((row) => [...row]);
    bothFilled[3][6] = 'Nguyễn Văn A';
    const ambiguous = await handleDoiCommand(
      { text: 'a2 ca2 Phạm Hữu Luân', chatId: 'leader_1', senderId: 'leader_1', messageId: 'multi_5' },
      { now, database: mockDb, zaloClient: zalo, rowsBySquad: { main: bothFilled }, skipSend: true }
    );
    expect(ambiguous.success).toBe(false);
    expect(ambiguous.reply).toContain('có nhiều vị trí');
    expect(ambiguous.reply).toContain('a2 ca2-1 <tên>');
    expect(ambiguous.reply).toContain('a2 ca2-2 <tên>');
    expect(sheetsClient.updateSheetCell).not.toHaveBeenCalled();
  });

  it('skips Google Sheets read when both gate and culi are already reminded for the slot', async () => {
    const readSpy = vi.spyOn(sheetsClient, 'readSheetTab');
    const zalo = new ZaloClient('token');
    const sendSpy = vi.spyOn(zalo, 'sendMessage').mockResolvedValue({ messageId: 'r_skip', raw: {} });
    const now = new Date(2026, 8, 1, 17, 0);

    saveReminderMark(
      { date: dutyDateForSquad('main', now), slot: 'gate', reminderCount: 1, lastReminderSlot: '17:00', adminWarned: false },
      mockDb
    );
    saveReminderMark(
      { date: dutyDateForSquad('culi', now), slot: 'culi', reminderCount: 1, lastReminderSlot: '17:00', adminWarned: false },
      mockDb
    );

    const res = await runExternalDutyReminders(now, { zaloClient: zalo, database: mockDb });
    expect(res).toEqual({ triggered: false, slotTime: '17:00', reason: 'already_reminded' });
    expect(readSpy).not.toHaveBeenCalled();
    expect(sendSpy).not.toHaveBeenCalled();
  });

  it('expires pending confirmation entries after the 30-minute TTL', () => {
    const baseMs = Date.now();
    const item = {
      squad: 'main' as const,
      date: '02/09/2026',
      shiftKey: 'Ca 2 (06:00 - 07:00)',
      shiftLabel: 'Ca 2 (06:00 - 07:00)',
      caNumber: 2,
      alias: 'a2',
      names: ['Lê Hoàng Vũ'],
      cleared: false,
      previous: 'Nguyễn Kiến Quốc',
      rowIndex: 3,
      colIndex: 3,
      tabName: 'Tab_Main',
    };
    savePendingChanges('leader_1', 'leader_1', [item], mockDb);
    expect(getPendingChanges('leader_1', 'leader_1', mockDb, baseMs + 29 * 60 * 1000)).toHaveLength(1);
    expect(getPendingChanges('leader_1', 'leader_1', mockDb, baseMs + 31 * 60 * 1000)).toEqual([]);
  });
});

describe('external duty dashboard API', () => {
  let server: Server;
  let baseUrl: string;
  let mockDb: Database.Database;

  beforeEach(async () => {
    mockDb = new Database(':memory:');
    storeModule.initTables(mockDb);
    storeModule.setDatabase(mockDb);
    delete process.env.PARTNER_LEADER_USER_ID;
    configModule.setConfig({
      squads: {},
      recipients: { admin: 'chat_admin' },
      schedules: [],
      reminders: [],
    });
    const app = express();
    app.use(express.json());
    app.use(webRouter);
    await new Promise<void>((resolve) => {
      server = app.listen(0, () => {
        const addr = server.address() as { port: number };
        baseUrl = `http://127.0.0.1:${addr.port}`;
        resolve();
      });
    });
  });

  afterEach(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    mockDb.close();
    storeModule.setDatabase(null);
  });

  it('PUT then GET stores the partner ids, aliases, and reminder times', async () => {
    const put = await fetch(`${baseUrl}/api/external-duty`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        partnerLeaderUserId: 'leader_9',
        partnerChatId: 'chat_partner_9',
        extraEditorIdsText: 'editor_a\neditor_b',
        aliasMain: 'a2',
        aliasCuli: 'culi',
        reminderTimesInput: '17:00, 17:45',
        maxReminders: 2,
      }),
    });
    expect(put.status).toBe(200);
    const saved = await put.json();
    expect(saved.config.partnerLeaderUserId).toBe('leader_9');
    expect(saved.config.partnerChatId).toBe('chat_partner_9');
    expect(saved.config.extraEditorIds).toEqual(['editor_a', 'editor_b']);

    const got = await fetch(`${baseUrl}/api/external-duty`);
    const data = await got.json();
    expect(data.config.partnerLeaderUserId).toBe('leader_9');
    expect(data.config.aliasMain).toBe('a2');
    expect(data.config.reminderTimesInput).toBe('17:00, 17:45');
    expect(getExternalDutyConfig(mockDb).maxReminders).toBe(2);
    expect(storeModule.getRecipient('squad_partner', mockDb)?.chat_id).toBe('chat_partner_9');
  });

  it('rejects a duplicated alias and an impossible reminder time', async () => {
    const ok = await fetch(`${baseUrl}/api/external-duty`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        partnerLeaderUserId: 'leader_9',
        partnerChatId: 'chat_partner_9',
        aliasMain: 'a2',
        aliasCuli: 'culi',
        reminderTimesInput: '17:00, 17:45',
        maxReminders: 2,
      }),
    });
    expect(ok.status).toBe(200);

    const sameAlias = await fetch(`${baseUrl}/api/external-duty`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ aliasMain: 'a2', aliasCuli: 'A2' }),
    });
    expect(sameAlias.status).toBe(400);
    const sameBody = await sameAlias.json();
    expect(sameBody.success).toBe(false);
    expect(sameBody.error).toContain('khác nhau');

    const badTime = await fetch(`${baseUrl}/api/external-duty`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ reminderTimesInput: '25:99' }),
    });
    expect(badTime.status).toBe(400);

    const kept = await fetch(`${baseUrl}/api/external-duty`);
    const data = await kept.json();
    expect(data.config.aliasCuli).toBe('culi');
    expect(data.config.reminderTimesInput).toBe('17:00, 17:45');
  });
});
