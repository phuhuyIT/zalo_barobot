/**
 * zaloClient.ts
 *
 * Client gọi trực tiếp REST API của Zalo Bot Platform (https://bot-api.zapps.me)
 * bằng native fetch của Node 22 (không phụ thuộc axios).
 */

export interface SendMessageResult {
  messageId: string;
  raw: Record<string, unknown>;
}

/** Đoạn định dạng trên text thô. start/len tính theo UTF-16, giống chỉ số chuỗi JavaScript. */
export interface ZaloTextStyle {
  start: number;
  len: number;
  st: string[];
}

export interface SendPhotoResult {
  messageId: string;
  raw: Record<string, unknown>;
}

const ZALO_TIMEOUT_MS = 15_000;

export class ZaloClient {
  private token: string;
  private baseUrl: string;

  constructor(token?: string, baseUrl?: string) {
    this.token = (token || process.env.ZALO_BOT_TOKEN || '').trim();
    this.baseUrl = (baseUrl || process.env.ZALO_BASE_URL || 'https://bot-api.zapps.me').replace(/\/$/, '');
  }

  private endpoint(path: string): string {
    return `${this.baseUrl}/bot${this.token}${path}`;
  }

  private async requestJson(
    path: string,
    init: { method: 'GET' | 'POST'; body?: Record<string, unknown> }
  ): Promise<Record<string, unknown>> {
    const res = await fetch(this.endpoint(path), {
      method: init.method,
      headers: { 'Content-Type': 'application/json' },
      body: init.body !== undefined ? JSON.stringify(init.body) : undefined,
      signal: AbortSignal.timeout(ZALO_TIMEOUT_MS),
    });
    let data: Record<string, unknown> = {};
    try {
      const parsed = (await res.json()) as unknown;
      if (parsed && typeof parsed === 'object') data = parsed as Record<string, unknown>;
    } catch {
      // non-JSON body
    }
    if (!res.ok) {
      const desc = typeof data.description === 'string' && data.description ? data.description : `HTTP ${res.status}`;
      throw new Error(desc);
    }
    return data;
  }

  private extractMessageId(data: Record<string, unknown>): string {
    const result = data.result;
    const id = result && typeof result === 'object' && 'message_id' in result
      ? result.message_id
      : data.message_id;
    if (data.ok === true) {
      if (typeof id === 'string' && id.trim()) return id.trim();
      if (typeof id === 'number' && Number.isSafeInteger(id) && id > 0) return String(id);
    }
    throw new Error('Zalo không xác nhận gửi thành công với message_id hợp lệ.');
  }

  /**
   * Gửi tin nhắn văn bản đến chat_id (nhóm hoặc cá nhân).
   */
  async sendMessage(
    chatId: string,
    text: string,
    options?: { textStyles?: ZaloTextStyle[] }
  ): Promise<SendMessageResult> {
    if (!this.token) {
      throw new Error('ZALO_BOT_TOKEN chưa được cấu hình.');
    }

    try {
      const data = await this.requestJson('/sendMessage', {
        method: 'POST',
        body: {
          chat_id: chatId,
          text,
          ...(options?.textStyles && options.textStyles.length > 0
            ? { text_styles: options.textStyles }
            : {}),
        },
      });

      if (data.ok === false) {
        throw new Error(
          typeof data.description === 'string' && data.description
            ? data.description
            : `Gửi tin nhắn thất bại: mã lỗi ${String(data.error_code ?? '')}`
        );
      }

      return { messageId: this.extractMessageId(data), raw: data };
    } catch (error: unknown) {
      const errMsg = error instanceof Error ? error.message : String(error);
      throw new Error(`Lỗi gửi tin nhắn Zalo tới chat_id ${chatId}: ${errMsg}`, { cause: error });
    }
  }

  /**
   * Gửi ảnh qua URL https (không phải đường dẫn đĩa — docs sendPhoto).
   * Dùng cho QR login (Step 5) và báo cáo proof (Step 10).
   */
  async sendPhoto(chatId: string, photoUrl: string, caption?: string): Promise<SendPhotoResult> {
    if (!this.token) {
      throw new Error('ZALO_BOT_TOKEN chưa được cấu hình.');
    }
    if (!/^https:\/\//i.test(photoUrl)) {
      throw new Error('sendPhoto yêu cầu URL https, không nhận đường dẫn file.');
    }

    try {
      const payload: Record<string, unknown> = {
        chat_id: chatId,
        photo: photoUrl,
      };
      if (caption) payload.caption = caption;

      const data = await this.requestJson('/sendPhoto', { method: 'POST', body: payload });
      if (data.ok === false) {
        throw new Error(
          typeof data.description === 'string' && data.description
            ? data.description
            : `Gửi ảnh thất bại: mã lỗi ${String(data.error_code ?? '')}`
        );
      }

      return { messageId: this.extractMessageId(data), raw: data };
    } catch (error: unknown) {
      const errMsg = error instanceof Error ? error.message : String(error);
      throw new Error(`Lỗi gửi ảnh Zalo tới chat_id ${chatId}: ${errMsg}`, { cause: error });
    }
  }

  /**
   * Xóa tin nhắn cũ (F4 - Best Effort).
   * Quy tắc mục 5.3: Nếu API lỗi hoặc không hỗ trợ, ghi log cảnh báo và tiếp tục,
   * TUYỆT ĐỐI không throw exception làm gián đoạn việc gửi tin mới.
   */
  async deleteMessage(chatId: string, messageId: string): Promise<boolean> {
    if (!this.token || !messageId) return false;

    try {
      const data = await this.requestJson('/deleteMessage', {
        method: 'POST',
        body: { chat_id: chatId, message_id: messageId },
      });

      if (data.ok) {
        return true;
      }

      console.warn(`[ZaloClient] deleteMessage không thành công (chat_id: ${chatId}, msg: ${messageId}):`, data);
      return false;
    } catch (error: unknown) {
      const errMsg = error instanceof Error ? error.message : String(error);
      console.warn(
        `[ZaloClient] Lỗi khi gọi deleteMessage (chat_id: ${chatId}, msg: ${messageId}): ${errMsg}`
      );
      return false;
    }
  }

  /**
   * Thiết lập webhook URL cho Zalo Bot.
   */
  async setWebhook(url: string, secretToken?: string): Promise<Record<string, unknown>> {
    if (!this.token) {
      throw new Error('ZALO_BOT_TOKEN chưa được cấu hình.');
    }

    const payload: Record<string, unknown> = { url };
    if (secretToken) {
      payload.secret_token = secretToken;
    }

    return this.requestJson('/setWebhook', { method: 'POST', body: payload });
  }

  /**
   * Lấy thông tin về Bot hiện tại.
   */
  async getMe(): Promise<Record<string, unknown>> {
    if (!this.token) {
      throw new Error('ZALO_BOT_TOKEN chưa được cấu hình.');
    }

    return this.requestJson('/getMe', { method: 'GET' });
  }
}

let sharedClient: ZaloClient | null = null;
let sharedClientKey = '';

/** Dùng chung một ZaloClient theo token/baseUrl hiện tại để tránh khởi tạo lặp. */
export function getSharedZaloClient(): ZaloClient {
  const key = `${(process.env.ZALO_BOT_TOKEN || '').trim()}|${(process.env.ZALO_BASE_URL || '').trim()}`;
  if (!sharedClient || sharedClientKey !== key) {
    sharedClient = new ZaloClient();
    sharedClientKey = key;
  }
  return sharedClient;
}
