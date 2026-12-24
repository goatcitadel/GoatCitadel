import { TIME_UNAVAILABLE, formatAbsoluteTime, presentTime } from "@goatcitadel/mission-control-shared/content/format";

/**
 * The one way the cockpit shows a time: relative text when recent ("5 minutes ago"), the full date and time as the
 * title, and the machine value on `<time dateTime>`. `absolute` shows the full date and time as the visible text;
 * `text` shows the caller's own words for it.
 */
export function TimeText({
  value,
  absolute,
  text,
  prefix,
  className,
}: {
  value: string | number | Date | null | undefined;
  absolute?: boolean;
  /** Words for this time that read better in a sentence, for example "tomorrow at 3:00 PM". */
  text?: string;
  /** Plain words before the time, for example "Updated". */
  prefix?: string;
  className?: string;
}) {
  const time = presentTime(value);
  if (!time) return <span className={className}>{prefix ? `${prefix} at an unknown time` : TIME_UNAVAILABLE}</span>;
  return (
    <time dateTime={time.dateTime} title={time.title} className={className}>
      {prefix ? `${prefix} ` : ""}
      {text ?? (absolute ? formatAbsoluteTime(value) : time.text)}
    </time>
  );
}
