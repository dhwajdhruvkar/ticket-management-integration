// Durations on the Home dashboard. From 24 hours up they are shown in days.

/** Agent performance table, e.g. "23h 59m", then "133d 10h 32m". */
export function formatMinutes(mins: number | null): string {
  if (mins === null) return "—";
  const total = Math.round(mins);
  const hours = Math.floor(total / 60);
  if (hours >= 24) return `${Math.floor(hours / 24)}d ${hours % 24}h ${total % 60}m`;
  return hours ? `${hours}h ${total % 60}m` : `${total % 60}m`;
}

/** Compact form for the headline cards, e.g. "45m", "2.5h", "1.5d". */
export function formatCompactMinutes(mins: number): string {
  if (mins >= 24 * 60) return `${(mins / (24 * 60)).toFixed(1)}d`;
  return mins >= 60 ? `${(mins / 60).toFixed(1)}h` : `${Math.round(mins)}m`;
}
