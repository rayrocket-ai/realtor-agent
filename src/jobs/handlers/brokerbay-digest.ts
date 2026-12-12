import { notifyOperators } from "../../operator/channel.js";
import { buildDigest } from "../../showing-agent/day.js";
import type { JobHandler } from "./index.js";

/** 7:15 AM: today's route and showings. 6:30 PM: tomorrow's preview (only when there's something). */
export const brokerbayMorningDigestHandler: JobHandler = async () => {
  const text = await buildDigest("morning");
  if (text) await notifyOperators(text);
};

export const brokerbayEveningDigestHandler: JobHandler = async () => {
  const text = await buildDigest("evening");
  if (text) await notifyOperators(text);
};
