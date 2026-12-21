'use strict';

function validDate(date) {
  return typeof date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(date)
    && !Number.isNaN(Date.parse(date + 'T12:00:00Z'))
    && new Date(date + 'T12:00:00Z').toISOString().slice(0, 10) === date;
}

function activeAttendanceDate(profile, term, year, date, calendar) {
  if (!validDate(date) || term !== profile?.currentTerm || year !== profile?.currentYear)
    return {allowed:false, reason:'outside'};
  const key = `${term}__${year}`;
  const map = profile.termDates && typeof profile.termDates === 'object' ? profile.termDates : {};
  const saved = [map[key], map[encodeURIComponent(key)], map[term], map[year]]
    .find(item => item && validDate(item.start) && validDate(item.end));
  const start = saved?.start || profile.termStartDate || profile.termOpens || profile.termStart;
  const end = saved?.end || profile.termEndDate || profile.termCloses || profile.termEnd;
  if (!validDate(start) || !validDate(end) || start > end || date < start || date > end)
    return {allowed:false, reason:'outside'};
  const weekday = new Date(date + 'T12:00:00Z').getUTCDay();
  if (weekday === 0 || weekday === 6) return {allowed:false, reason:'weekend'};
  const type = String(calendar?.type || '').toLowerCase();
  if (['holiday','midterm','strike'].includes(type)) return {allowed:false, reason:type};
  return {allowed:true, reason:'open'};
}

module.exports = {validDate,activeAttendanceDate};
