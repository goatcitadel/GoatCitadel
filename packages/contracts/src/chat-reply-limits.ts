/** How long one Chat reply may keep working. A missing or `null` value means there is no such limit. */
export interface ChatReplyLimits {
  readonly maxMinutes?: number | null;
  readonly maxToolCalls?: number | null;
}
