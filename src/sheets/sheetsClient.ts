/**
 * sheetsClient.ts
 *
 * Client kết nối Google Sheets REST API v4 bằng google-auth-library + fetch
 * (không dùng gói googleapis nặng). Đọc và ghi ô khi lệnh doi đổi người trực.
 * Hỗ trợ credentials qua file JSON (GOOGLE_APPLICATION_CREDENTIALS)
 * hoặc qua chuỗi JSON trong biến môi trường (GOOGLE_SERVICE_ACCOUNT_JSON).
 */

import { GoogleAuth } from 'google-auth-library';
import fs from 'fs';
import path from 'path';

let cachedAuth: GoogleAuth | null = null;

/** Đọc và ghi. Quyền Viewer trên spreadsheet không đủ cho lệnh doi. */
const SHEETS_SCOPE = 'https://www.googleapis.com/auth/spreadsheets';
const SHEETS_API = 'https://sheets.googleapis.com/v4/spreadsheets';
const SHEETS_TIMEOUT_MS = 15_000;

function getAuth(): GoogleAuth {
  if (cachedAuth) return cachedAuth;

  if (process.env.GOOGLE_SERVICE_ACCOUNT_JSON) {
    try {
      const credentials = JSON.parse(process.env.GOOGLE_SERVICE_ACCOUNT_JSON);
      cachedAuth = new GoogleAuth({ credentials, scopes: [SHEETS_SCOPE] });
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      throw new Error(`Lỗi parse GOOGLE_SERVICE_ACCOUNT_JSON: ${msg}`, { cause: err });
    }
  } else if (process.env.GOOGLE_APPLICATION_CREDENTIALS) {
    const credPath = path.resolve(process.cwd(), process.env.GOOGLE_APPLICATION_CREDENTIALS);
    if (!fs.existsSync(credPath)) {
      throw new Error(`File Google Service Account không tồn tại tại: ${credPath}`);
    }
    cachedAuth = new GoogleAuth({ keyFile: credPath, scopes: [SHEETS_SCOPE] });
  } else {
    // Dự phòng mặc định của Google Cloud SDK
    cachedAuth = new GoogleAuth({ scopes: [SHEETS_SCOPE] });
  }
  return cachedAuth;
}

async function authHeaders(): Promise<Record<string, string>> {
  const client = await getAuth().getClient();
  const { token } = await client.getAccessToken();
  if (!token) throw new Error('Không lấy được access token Google Sheets.');
  return { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };
}

interface GoogleApiError {
  code: number;
  status: number;
  message: string;
}

async function toApiError(res: Response): Promise<GoogleApiError> {
  let message = `HTTP ${res.status}`;
  try {
    const body = (await res.json()) as { error?: { message?: string } };
    if (body?.error?.message) message = body.error.message;
  } catch {
    // body không phải JSON
  }
  return { code: res.status, status: res.status, message };
}

function quoteTab(tabName: string): string {
  return `'${tabName.replace(/'/g, "''")}'`;
}

/**
 * Đọc toàn bộ dữ liệu của một tab từ Google Sheet với range động.
 * Sử dụng valueRenderOption: 'FORMATTED_VALUE' để nhận giá trị đã được format theo bảng tính.
 */
export async function readSheetTab(
  spreadsheetId: string,
  tabName: string
): Promise<unknown[][]> {
  try {
    const url =
      `${SHEETS_API}/${encodeURIComponent(spreadsheetId)}/values/` +
      `${encodeURIComponent(quoteTab(tabName))}?valueRenderOption=FORMATTED_VALUE`;
    const res = await fetch(url, {
      headers: await authHeaders(),
      signal: AbortSignal.timeout(SHEETS_TIMEOUT_MS),
    });
    if (!res.ok) throw await toApiError(res);
    const data = (await res.json()) as { values?: unknown[][] };
    return data.values || [];
  } catch (error: unknown) {
    const errObj = error as { code?: number; message?: string } | undefined;
    if (errObj?.code === 404 || errObj?.message?.includes('Unable to parse range')) {
      throw new Error(`Không tìm thấy tab sheet '${tabName}' hoặc Spreadsheet ID không tồn tại.`, {
        cause: error,
      });
    }
    const msg = error instanceof Error ? error.message : errObj?.message || String(error);
    throw new Error(`Lỗi khi đọc Google Sheet tab '${tabName}': ${msg}`, { cause: error });
  }
}

/** Cột 0 → A, cột 4 → E. */
export function columnIndexToA1(colIndex: number): string {
  let n = colIndex + 1;
  let letters = '';
  while (n > 0) {
    const rem = (n - 1) % 26;
    letters = String.fromCharCode(65 + rem) + letters;
    n = Math.floor((n - 1) / 26);
  }
  return letters;
}

const SHEET_WRITE_FAILED = 'Không ghi được Google Sheet. Thử lại sau.';

/** 403 nghĩa là spreadsheet chưa chia sẻ quyền Editor cho service account. */
export function toSheetWriteError(error: unknown, tabName: string, a1: string): Error {
  const errObj = error as { code?: number; status?: number; message?: string; response?: { status?: number } };
  const status = errObj?.code || errObj?.status || errObj?.response?.status;
  if (status === 403) {
    return new Error(
      'Không ghi được Google Sheet. Hãy chia sẻ quyền Người chỉnh sửa (Editor) cho service account của bot.',
      { cause: error }
    );
  }
  const msg = error instanceof Error ? error.message : errObj?.message || String(error);
  console.error(`[Sheets] Ghi ô ${a1} trên tab '${tabName}' thất bại:`, msg);
  return new Error(SHEET_WRITE_FAILED, { cause: error });
}

/**
 * Ghi một ô dưới dạng văn bản. value rỗng nghĩa là xóa nội dung ô đó.
 * RAW giữ nguyên tên người trực, không biến `=` hoặc ngày thành công thức.
 */
export async function updateSheetCell(
  spreadsheetId: string,
  tabName: string,
  rowIndex: number,
  colIndex: number,
  value: string
): Promise<void> {
  const a1 = `${columnIndexToA1(colIndex)}${rowIndex + 1}`;
  const range = `${quoteTab(tabName)}!${a1}`;
  try {
    const url =
      `${SHEETS_API}/${encodeURIComponent(spreadsheetId)}/values/` +
      `${encodeURIComponent(range)}?valueInputOption=RAW`;
    const res = await fetch(url, {
      method: 'PUT',
      headers: await authHeaders(),
      body: JSON.stringify({ values: [[value]] }),
      signal: AbortSignal.timeout(SHEETS_TIMEOUT_MS),
    });
    if (!res.ok) throw await toApiError(res);
  } catch (error: unknown) {
    throw toSheetWriteError(error, tabName, a1);
  }
}

export interface SheetCellUpdate {
  tabName: string;
  rowIndex: number;
  colIndex: number;
  value: string;
}

/** Ghi nhiều ô bằng một request values:batchUpdate. Một ô thì dùng updateSheetCell. */
export async function updateSheetCellsBatch(
  spreadsheetId: string,
  updates: SheetCellUpdate[]
): Promise<void> {
  if (updates.length === 0) return;
  if (updates.length === 1) {
    const u = updates[0];
    await updateSheetCell(spreadsheetId, u.tabName, u.rowIndex, u.colIndex, u.value);
    return;
  }
  const first = updates[0];
  const firstA1 = `${columnIndexToA1(first.colIndex)}${first.rowIndex + 1}`;
  try {
    const res = await fetch(`${SHEETS_API}/${encodeURIComponent(spreadsheetId)}/values:batchUpdate`, {
      method: 'POST',
      headers: await authHeaders(),
      body: JSON.stringify({
        valueInputOption: 'RAW',
        data: updates.map((u) => ({
          range: `${quoteTab(u.tabName)}!${columnIndexToA1(u.colIndex)}${u.rowIndex + 1}`,
          values: [[u.value]],
        })),
      }),
      signal: AbortSignal.timeout(SHEETS_TIMEOUT_MS),
    });
    if (!res.ok) throw await toApiError(res);
  } catch (error: unknown) {
    throw toSheetWriteError(error, first.tabName, firstA1);
  }
}
