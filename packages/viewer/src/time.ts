import type { Timestamp } from "@pecia/wiki-api";
import * as DateTime from "effect/DateTime";

/** How long ago a time the API gave was, such as "3 hours ago". */
export const timeAgo = (time: Timestamp): string => {
  const seconds =
    DateTime.toEpochMillis(DateTime.nowUnsafe()) / 1000 - DateTime.toEpochMillis(DateTime.makeUnsafe(time)) / 1000;
  const units: Array<[Intl.RelativeTimeFormatUnit, number]> = [
    ["year", 31_536_000],
    ["month", 2_592_000],
    ["day", 86_400],
    ["hour", 3600],
    ["minute", 60],
  ];
  const format = new Intl.RelativeTimeFormat(undefined, { numeric: "auto" });
  for (const [unit, size] of units) {
    if (seconds >= size) {
      return format.format(-Math.floor(seconds / size), unit);
    }
  }
  return "just now";
};
