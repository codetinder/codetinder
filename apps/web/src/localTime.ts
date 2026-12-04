/** The API's ISO time as this browser writes it, in the visitor's locale and time zone. */
export const formatLocalTime = (isoTime: string, options: Intl.DateTimeFormatOptions): string =>
  // biome-ignore lint/plugin/no-date: Safari has no Temporal, and formatting a timestamp is not worth shipping its polyfill.
  new Intl.DateTimeFormat(undefined, options).format(new Date(isoTime));
