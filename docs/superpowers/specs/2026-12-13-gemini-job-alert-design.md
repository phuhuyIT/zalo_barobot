# Gemini job failure alert

Approved 2026-12-13. The admin wants one Zalo message when a proof job has stopped, so a bad Gemini key or a failed download is visible.

## Rule

A live group photo is one job: the first try, then up to two more when the failure can be retried (download failed, Gemini network error, HTTP 5xx, or a rate limit that asks to wait at most two minutes). No Zalo message while another try is queued. One message when the job stops: the third try failed, or this failure will not be tried again.

A missing key, every key rejected with 401 or 403, and a rate limit that asks to wait more than two minutes are already final on the first try. That attempt still sends the message.

Thêm ảnh and each /quet photo are a single try. Gemini's own short retries inside that try still run. When the try returns, the failure is final.

The message goes to the admin 1-1 chat. It includes Google's sentence and a masked key tail, and never the raw key. A scored photo (wrong post, not Facebook, no new action) is not an alert. The same sentence stays quiet until a later Gemini or download call of that kind succeeds, or the sentence changes.

## Approach

The worker already posts to the official bot, and the bot sends Zalo. The worker decides that the job is final, then posts the sentence. The bot does not decide retries.
