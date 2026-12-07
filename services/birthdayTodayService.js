const Employee = require('../models/Employee');
const env = require('../config/env');

const isLeapYear = (year) => (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;

const MONTH_ABBR = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

function getDateParts(date, timeZone = env.birthdayTimeZone) {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit'
  }).formatToParts(date);
  const values = Object.fromEntries(parts.map(({ type, value }) => [type, value]));
  return { year: Number(values.year), month: Number(values.month), day: Number(values.day) };
}

function toValidatedUtcDate(year, month, day) {
  if (!Number.isInteger(year) || !Number.isInteger(month) || !Number.isInteger(day)) return null;
  if (month < 1 || month > 12 || day < 1 || day > 31) return null;
  const candidate = new Date(Date.UTC(year, month - 1, day, 0, 0, 0, 0));
  if (
    candidate.getUTCFullYear() !== year ||
    candidate.getUTCMonth() !== month - 1 ||
    candidate.getUTCDate() !== day
  ) {
    return null;
  }
  return candidate;
}

function parseCalendarDateForStorage(rawDob, timeZone = env.birthdayTimeZone) {
  if (!rawDob || rawDob === '') return null;
  if (rawDob instanceof Date) {
    if (Number.isNaN(rawDob.getTime())) return null;
    if (rawDob.getUTCHours() === 0 && rawDob.getUTCMinutes() === 0 && rawDob.getUTCSeconds() === 0) {
      return new Date(Date.UTC(rawDob.getUTCFullYear(), rawDob.getUTCMonth(), rawDob.getUTCDate(), 0, 0, 0, 0));
    }
    const localParts = getDateParts(rawDob, timeZone);
    return new Date(Date.UTC(localParts.year, localParts.month - 1, localParts.day, 0, 0, 0, 0));
  }

  const trimmed = String(rawDob).trim();
  if (!trimmed) return null;

  const isoDateMatch = /^(\d{4})-(\d{1,2})-(\d{1,2})(?:$|T00:00:00(?:\.\d+)?Z?$|\s+00:00:00$)/i.exec(trimmed);
  if (isoDateMatch) {
    return toValidatedUtcDate(Number(isoDateMatch[1]), Number(isoDateMatch[2]), Number(isoDateMatch[3]));
  }

  const dmyMatch = /^(\d{1,2})[/\-](\d{1,2})[/\-](\d{4})$/.exec(trimmed);
  if (dmyMatch) {
    return toValidatedUtcDate(Number(dmyMatch[3]), Number(dmyMatch[2]), Number(dmyMatch[1]));
  }

  const ymdSlashMatch = /^(\d{4})\/(\d{1,2})\/(\d{1,2})$/.exec(trimmed);
  if (ymdSlashMatch) {
    return toValidatedUtcDate(Number(ymdSlashMatch[1]), Number(ymdSlashMatch[2]), Number(ymdSlashMatch[3]));
  }

  const parsed = new Date(trimmed);
  if (Number.isNaN(parsed.getTime())) return null;
  const parts = getDateParts(parsed, timeZone);
  return new Date(Date.UTC(parts.year, parts.month - 1, parts.day, 0, 0, 0, 0));
}

function extractCalendarMonthDay(dateOfBirth, timeZone = env.birthdayTimeZone) {
  if (!dateOfBirth) return null;
  if (typeof dateOfBirth === 'string') {
    const trimmed = dateOfBirth.trim();
    const isoDateMatch = /^(\d{4})-(\d{1,2})-(\d{1,2})(?:$|T00:00:00(?:\.\d+)?Z?$|\s+00:00:00$)/i.exec(trimmed);
    if (isoDateMatch) {
      return { month: Number(isoDateMatch[2]), day: Number(isoDateMatch[3]) };
    }
    const dmyMatch = /^(\d{1,2})[/\-](\d{1,2})[/\-](\d{4})$/.exec(trimmed);
    if (dmyMatch) {
      return { month: Number(dmyMatch[2]), day: Number(dmyMatch[1]) };
    }
  }

  const dob = dateOfBirth instanceof Date ? dateOfBirth : new Date(dateOfBirth);
  if (Number.isNaN(dob.getTime())) return null;

  if (dob.getUTCHours() === 0 && dob.getUTCMinutes() === 0 && dob.getUTCSeconds() === 0) {
    return { month: dob.getUTCMonth() + 1, day: dob.getUTCDate() };
  }
  const parts = getDateParts(dob, timeZone);
  return { month: parts.month, day: parts.day };
}

function isBirthdayToday(dateOfBirth, today, timeZone = env.birthdayTimeZone) {
  const md = extractCalendarMonthDay(dateOfBirth, timeZone);
  if (!md) return false;
  const celebratedDay = md.month === 2 && md.day === 29 && !isLeapYear(today.year) ? 28 : md.day;
  return today.month === md.month && today.day === celebratedDay;
}

async function getTodaysBirthdays({ now = new Date(), timeZone = env.birthdayTimeZone } = {}) {
  // Validate the configured IANA timezone explicitly; Intl throws for invalid values.
  const today = getDateParts(now, timeZone);
  const employees = await Employee.find({
    status: { $in: ['ACTIVE', 'ON_LEAVE', 'PROBATION', 'active', 'on_leave', 'probation'] },
    isDeleted: { $ne: true },
    dateOfBirth: { $ne: null }
  }).select('firstName lastName department designation profileImage employeeId dateOfBirth').lean();

  const birthdays = employees
    .filter((employee) => isBirthdayToday(employee.dateOfBirth, today, timeZone))
    .map((employee) => {
      const md = extractCalendarMonthDay(employee.dateOfBirth, timeZone);
      const celebratedDay = md && md.month === 2 && md.day === 29 && !isLeapYear(today.year) ? 28 : (md?.day || today.day);
      const bMonth = md?.month || today.month;
      return {
        id: employee._id.toString(),
        employeeId: employee.employeeId || '',
        name: `${employee.firstName || ''} ${employee.lastName || ''}`.trim() || employee.employeeId || 'Employee',
        department: employee.department || 'Unassigned',
        designation: employee.designation || '',
        profileImage: employee.profileImage || null,
        birthdayMonth: bMonth,
        birthdayDay: celebratedDay,
        birthdayFormatted: `${MONTH_ABBR[bMonth - 1] || ''} ${celebratedDay}`.trim()
      };
    })
    .sort((a, b) => a.name.localeCompare(b.name));

  const date = `${today.year}-${String(today.month).padStart(2, '0')}-${String(today.day).padStart(2, '0')}`;
  return { date, timeZone, birthdays, total: birthdays.length };
}

module.exports = {
  getTodaysBirthdays,
  getDateParts,
  extractCalendarMonthDay,
  parseCalendarDateForStorage,
  isBirthdayToday,
  isLeapYear
};
