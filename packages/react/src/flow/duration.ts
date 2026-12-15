export function elapsed(ms: number, ticking = false) {
  const total = Math.max(ticking ? 0 : 1, Math.round(ms / 1000)),
    seconds = total % 60;
  const minutes = Math.floor(total / 60) % 60,
    hours = Math.floor(total / 3600);
  if (hours >= 24)
    return Math.floor(hours / 24) + ' 天 ' + (hours % 24) + ' 小时 ' + minutes + ' 分';
  if (hours) return hours + ' 小时 ' + minutes + ' 分';
  if (minutes) return minutes + 'm' + (seconds || ticking ? ' ' + seconds + 's' : '');
  return seconds + 's';
}
