import axios from "axios";
import { logger } from "../monitor/logger";

let warnedDisabled = false;

/**
 * Sends one Telegram message (bot: @marstrading9999_bot).
 *
 * The text is POSTed as JSON. It used to travel in a URL query string, where a `+` arrived as a
 * space and a `&` or `#` cut the message short, so a claim reported as "(+2.00)" read "( 2.00)".
 * `%0A` is still accepted as a line break for the callers written for that query-string format.
 */
export const sendTelegramMessage = async (message: string) => {
  const token = process.env.TELEGRAM_BOT_TOKEN?.trim();
  const chatId = process.env.TELEGRAM_CHAT_ID?.trim();
  if (!token || !chatId) {
    if (!warnedDisabled) {
      warnedDisabled = true;
      logger.warn("telegram disabled: TELEGRAM_BOT_TOKEN or TELEGRAM_CHAT_ID missing");
    }
    return false;
  }

  try {
    await axios.post(
      `https://api.telegram.org/bot${token}/sendMessage`,
      { chat_id: chatId, text: message.replace(/%0A/g, "\n") },
      { timeout: 5000 },
    );
  } catch (error) {
    logger.error('mtsSendTelegramMessage error', error);
    return false;
  }

  return true;
}
