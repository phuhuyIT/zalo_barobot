import dotenv from 'dotenv';

dotenv.config();

async function run() {
  const token = process.env.ZALO_BOT_TOKEN;
  if (!token) {
    console.error('Vui lòng cấu hình ZALO_BOT_TOKEN trong .env');
    process.exit(1);
  }

  const baseUrl = (process.env.ZALO_BASE_URL || 'https://bot-api.zapps.me').replace(/\/$/, '');
  console.log('Đang hủy Webhook với Zalo Bot để chuyển lại sang chế độ Polling...');

  const res = await fetch(`${baseUrl}/bot${token}/deleteWebhook`, {
    method: 'POST',
    signal: AbortSignal.timeout(15_000),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(`HTTP ${res.status}: ${JSON.stringify(data)}`);
  }
  console.log('✅ Hủy Webhook thành công:', data);
}

run().catch((err: unknown) => {
  const msg = err instanceof Error ? err.message : String(err);
  console.error('❌ Lỗi hủy Webhook:', msg);
  process.exit(1);
});
