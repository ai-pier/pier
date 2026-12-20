import type { WaitLocale } from './waiting-presentation.ts';

export function elapsed(ms: number, ticking = false, locale: WaitLocale = 'zh') {
  const total = Math.max(ticking ? 0 : 1, Math.round(ms / 1000)),
    seconds = total % 60;
  const minutes = Math.floor(total / 60) % 60,
    hours = Math.floor(total / 3600);
  if (hours) {
    const days = Math.floor(hours / 24);
    if (locale === 'en') return (days ? days + 'd ' : '') + (hours % 24) + 'h ' + minutes + 'm';
    return (days ? days + ' 天 ' : '') + (hours % 24) + ' 小时 ' + minutes + ' 分';
  }
  if (minutes) return minutes + 'm' + (seconds || ticking ? ' ' + seconds + 's' : '');
  return seconds + 's';
}
