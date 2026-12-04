const mongoose = require('mongoose');
const User = require('../models/User');
const Employee = require('../models/Employee');
const Attendance = require('../models/Attendance');
const DepartmentSchedule = require('../models/DepartmentSchedule');
const Leave = require('../models/Leave');
const HRDocument = require('../models/HRDocument');
const { calculateLateness } = require('../utils/scheduleHelper');
const { AppError } = require('../middleware/errorMiddleware');
const { normalizeLeaveType, enrichLeaveResponse, enrichLeaveResponses } = require('../utils/leaveResponseHelper');
const { getDateKey, getUtcDateForKey, classifyCheckIn, getScheduleForDepartment } = require('../utils/attendanceSchedule');

/**
 * Normalize date to UTC midnight for consistent daily tracking
 */
const getMidnightToday = (date = new Date()) => {
  const d = new Date(date);
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), 0, 0, 0, 0));
};

const getEndOfDay = (date = new Date()) => {
  const d = new Date(date);
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), 23, 59, 59, 999));
};

const normalizeAttendanceWorkMode = (rawWorkMode, fallback = null) => {
  if (!rawWorkMode || typeof rawWorkMode !== 'string') return fallback;
  const trimmed = rawWorkMode.trim();
  if (!trimmed) return fallback;
  return trimmed;
};

const formatDurationMinutes = (totalMinutes = 0) => {
  const m = Math.max(0, Math.round(Number(totalMinutes) || 0));
  const hours = Math.floor(m / 60);
  const rem = m % 60;
  if (hours > 0 && rem > 0) return `${hours}h ${rem}m`;
  if (hours > 0) return `${hours}h`;
  return `${rem}m`;
};

const getLeaveQuotaBucket = (leaveType) => {
  const norm = normalizeLeaveType(leaveType);
  if (norm === 'SICK') return 'SICK';
  if (norm === 'MEDICAL') return 'MEDICAL';
  if (norm === 'CASUAL') return 'CASUAL';
  if (norm === 'ANNUAL' || norm === 'EARNED') return 'ANNUAL';
  if (norm === 'UNPAID') return 'UNPAID';
  return 'OTHER';
};

const CORE_LEAVE_TYPES = [
  { key: 'SICK', label: 'Sick Leave', envKey: 'ANNUAL_SICK_LEAVE_QUOTA', defaultQuota: 12 },
  { key: 'CASUAL', label: 'Paid / Casual Leave', envKey: 'ANNUAL_CASUAL_LEAVE_QUOTA', defaultQuota: 12 },
  { key: 'MEDICAL', label: 'Medical Leave', envKey: 'ANNUAL_MEDICAL_LEAVE_QUOTA', defaultQuota: 12 },
  { key: 'ANNUAL', label: 'Earned / Annual Leave', envKey: 'ANNUAL_EARNED_LEAVE_QUOTA', defaultQuota: 12 }
];

const resolveLeaveTargetYear = (year = null) => {
  const currentYear = Number(getDateKey(new Date(), 'Asia/Kolkata').slice(0, 4));
  const parsedYear = year != null ? Number.parseInt(year, 10) : currentYear;
  return Number.isFinite(parsedYear) && parsedYear >= 2000 && parsedYear <= 2100 ? parsedYear : currentYear;
};

const resolveEnvLeaveQuota = (envKey, fallback) => {
  const raw = Number(process.env[envKey]);
  return Number.isFinite(raw) ? Math.max(0, raw) : fallback;
};

const getDepartmentWorkingRulesCached = async (department, refDate, scheduleCache) => {
  const cacheKey = `${department || 'DEFAULT'}:${refDate.toISOString().slice(0, 10)}`;
  if (scheduleCache && scheduleCache.has(cacheKey)) {
    return scheduleCache.get(cacheKey);
  }
  const schedule = DepartmentSchedule.getEffectiveSchedule
    ? await DepartmentSchedule.getEffectiveSchedule(department, refDate)
    : null;
  const workingDaysOfWeek = DepartmentSchedule.getWorkingDaysForSchedule
    ? DepartmentSchedule.getWorkingDaysForSchedule(schedule, department)
    : [1, 2, 3, 4, 5, 6];
  const holidaysList = (DepartmentSchedule.getHolidaysForSchedule
    ? DepartmentSchedule.getHolidaysForSchedule(schedule)
    : []).map(h => String(h).slice(0, 10));
  const rules = { workingDaysOfWeek, holidaysList };
  if (scheduleCache) {
    scheduleCache.set(cacheKey, rules);
  }
  return rules;
};

const computeEffectiveLeaveContribution = async (
  leave,
  { yearStart, yearEnd, yearStartKey, yearEndKey, department, presentConflicts = [], consumedConflictKeys, scheduleCache }
) => {
  const bucketKey = getLeaveQuotaBucket(leave.leaveType);
  const isHalfDay = leave.durationType === 'HALF_DAY' || Number(leave.totalDays ?? leave.duration) === 0.5;
  const unitWeight = isHalfDay ? 0.5 : 1;

  const leaveStartStr = new Date(leave.startDate).toISOString().slice(0, 10);
  const leaveEndStr = new Date(leave.endDate).toISOString().slice(0, 10);

  let daysInYear;
  if (leaveStartStr >= yearStartKey && leaveEndStr <= yearEndKey) {
    daysInYear = isHalfDay ? 0.5 : Math.max(0.5, Number(leave.totalDays ?? leave.duration) || 1);
  } else {
    const { workingDaysOfWeek, holidaysList } = await getDepartmentWorkingRulesCached(department, yearStart, scheduleCache);
    const rangeStart = new Date(Math.max(new Date(leave.startDate).getTime(), yearStart.getTime()));
    const rangeEnd = new Date(Math.min(new Date(leave.endDate).getTime(), yearEnd.getTime()));
    let count = 0;
    const curr = new Date(Date.UTC(rangeStart.getUTCFullYear(), rangeStart.getUTCMonth(), rangeStart.getUTCDate()));
    const endUtc = new Date(Date.UTC(rangeEnd.getUTCFullYear(), rangeEnd.getUTCMonth(), rangeEnd.getUTCDate()));
    while (curr <= endUtc) {
      const dKey = curr.toISOString().slice(0, 10);
      if (workingDaysOfWeek.includes(curr.getUTCDay()) && !holidaysList.includes(dKey)) {
        count += 1;
      }
      curr.setUTCDate(curr.getUTCDate() + 1);
    }
    daysInYear = count;
  }

  if (leave.status === 'PENDING') {
    return {
      bucketKey,
      status: 'PENDING',
      daysInYear: Math.round(daysInYear * 100) / 100,
      effectiveUsed: 0,
      adjusted: 0
    };
  }

  let deduction = 0;
  for (const conflict of presentConflicts) {
    const cKey = conflict.dateKey;
    if (!cKey || cKey < yearStartKey || cKey > yearEndKey) continue;
    const idMatched = conflict.leave && String(conflict.leave) === String(leave._id);
    const dateMatched = cKey >= leaveStartStr && cKey <= leaveEndStr;
    if ((idMatched || dateMatched) && !consumedConflictKeys.has(`${leave._id}:${cKey}`)) {
      consumedConflictKeys.add(`${leave._id}:${cKey}`);
      deduction += unitWeight;
    }
  }

  const effectiveUsed = Math.max(0, daysInYear - deduction);
  const adjusted = Math.max(0, daysInYear - effectiveUsed);
  return {
    bucketKey,
    status: 'APPROVED',
    daysInYear: Math.round(daysInYear * 100) / 100,
    effectiveUsed: Math.round(effectiveUsed * 100) / 100,
    adjusted: Math.round(adjusted * 100) / 100
  };
};

class StaffService {
  /**
   * Helper to ensure employee profile exists for user
   */
  async getEmployeeOrThrow(user) {
    const employee = await this.getEmployeeForSelfAction(user, { autoCreate: false });
    if (!employee) {
      throw new AppError('No employee profile associated with this account. Please contact HR.', 404);
    }
    return employee;
  }

  /**
   * Resolves an Employee profile for the authenticated user.
   * For HR / SUPER_ADMIN users performing dashboard self-actions without a pre-existing
   * Employee document, read operations safely return null when autoCreate is false, while
   * write operations (check-in, leave apply) provision a linked Employee record.
   */
  async getEmployeeForSelfAction(user, { autoCreate = false } = {}) {
    let employee = await Employee.findOne({ user: user._id });
    if (!employee && user.email) {
      employee = await Employee.findOne({ email: user.email.toLowerCase().trim() });
      if (employee) {
        employee.user = user._id;
        await employee.save();
      }
    }
    if (!employee) {
      if (['HR', 'SUPER_ADMIN'].includes(user.role)) {
        if (!autoCreate) {
          return null;
        }
        const prefix = user.role === 'SUPER_ADMIN' ? 'SA' : 'HR';
        const existingWithPrefix = await Employee.find({ employeeId: new RegExp(`^${prefix}\\d+$`, 'i') })
          .select('employeeId')
          .lean();
        let nextNum = 1;
        for (const row of existingWithPrefix) {
          const parsed = Number.parseInt(String(row.employeeId).slice(prefix.length), 10);
          if (Number.isFinite(parsed) && parsed >= nextNum) {
            nextNum = parsed + 1;
          }
        }
        const generatedId = `${prefix}${String(nextNum).padStart(4, '0')}`;
        employee = await Employee.create({
          employeeId: generatedId,
          user: user._id,
          firstName: (user.firstName || (user.role === 'SUPER_ADMIN' ? 'Super' : 'HR')).trim(),
          lastName: (user.lastName || 'Admin').trim(),
          email: (user.email || `${generatedId.toLowerCase()}@hrmanagement.com`).toLowerCase().trim(),
          phone: user.phone || '',
          department: user.role === 'SUPER_ADMIN' ? 'Management' : 'Human Resources',
          designation: user.role === 'SUPER_ADMIN' ? 'Super Administrator' : 'HR Manager',
          employmentType: 'FULL_TIME',
          workMode: 'In-Office',
          status: 'ACTIVE'
        });
        return employee;
      }
      throw new AppError('No employee profile associated with this account. Please contact HR.', 404);
    }
    return employee;
  }

  /**
   * Builds normalized shift & attendance status summary for a given attendance record and schedule.
   */
  buildShiftSummary(attendance = null, schedule = null, employee = null) {
    const scheduledCheckIn =
      attendance?.scheduledCheckIn ||
      attendance?.scheduleSnapshot?.scheduledCheckIn ||
      schedule?.checkInTime ||
      '09:00';
    const scheduledCheckOut =
      attendance?.scheduledCheckOut ||
      attendance?.scheduleSnapshot?.scheduledCheckOut ||
      schedule?.checkOutTime ||
      '18:00';
    const shiftWindow = `${scheduledCheckIn} - ${scheduledCheckOut}`;

    const hasCheckIn = Boolean(attendance && attendance.checkIn);
    const hasCheckOut = Boolean(attendance && attendance.checkOut);
    const hasActiveBreak = Boolean(hasCheckIn && !hasCheckOut && attendance?.activeBreak?.breakType);

    let shiftStatus = 'NOT_CHECKED_IN';
    let shiftStatusLabel = 'Not Checked In';
    if (hasCheckOut) {
      shiftStatus = 'CHECKED_OUT';
      shiftStatusLabel = 'Checked Out';
    } else if (hasActiveBreak) {
      shiftStatus = 'ON_BREAK';
      shiftStatusLabel = 'On Break';
    } else if (hasCheckIn) {
      shiftStatus = 'CHECKED_IN';
      shiftStatusLabel = 'Checked In';
    }

    const totalBreakMinutes = Number(attendance?.totalBreakMinutes) || 0;
    let durationMinutes = 0;
    let workingHours = Number(attendance?.workingHours) || 0;

    if (hasCheckIn) {
      const checkInMs = new Date(attendance.checkIn).getTime();
      if (hasCheckOut) {
        if (workingHours > 0) {
          durationMinutes = Math.round(workingHours * 60);
        } else {
          const checkOutMs = new Date(attendance.checkOut).getTime();
          const netMs = Math.max(0, checkOutMs - checkInMs - totalBreakMinutes * 60000);
          durationMinutes = Math.round(netMs / 60000);
          workingHours = Math.round((netMs / 3600000) * 100) / 100;
        }
      } else {
        const activeBreakMs = hasActiveBreak && attendance.activeBreak?.startTime
          ? Math.max(0, Date.now() - new Date(attendance.activeBreak.startTime).getTime())
          : 0;
        const netMs = Math.max(0, Date.now() - checkInMs - totalBreakMinutes * 60000 - activeBreakMs);
        durationMinutes = Math.round(netMs / 60000);
        workingHours = Math.round((netMs / 3600000) * 100) / 100;
      }
    }

    return {
      attendanceId: attendance?._id ? String(attendance._id) : null,
      employeeId: employee?.employeeId || null,
      department: employee?.department || attendance?.scheduleSnapshot?.department || null,
      shiftWindow,
      scheduledCheckIn,
      scheduledCheckOut,
      shiftStatus,
      shiftStatusLabel,
      checkedIn: hasCheckIn,
      checkedOut: hasCheckOut,
      onBreak: hasActiveBreak,
      checkInTime: hasCheckIn ? new Date(attendance.checkIn).toISOString() : null,
      checkOutTime: hasCheckOut ? new Date(attendance.checkOut).toISOString() : null,
      workMode: attendance?.workMode || employee?.workMode || null,
      duration: formatDurationMinutes(durationMinutes),
      durationMinutes,
      workingHours,
      totalBreakMinutes,
      activeBreak: attendance?.activeBreak || null,
      breaksCount: Array.isArray(attendance?.breaks) ? attendance.breaks.length : 0,
      isLate: Boolean(attendance?.isLate || attendance?.late),
      minutesLate: Number(attendance?.minutesLate) || 0
    };
  }

  async getShiftSummaryForRecord(attendance = null, employee = null) {
    const schedule = employee?.department
      ? await getScheduleForDepartment(employee.department, attendance?.date || new Date())
      : null;
    return this.buildShiftSummary(attendance, schedule, employee);
  }

  async _emitShiftRealtime(user, attendance, employee, precomputedShiftSummary = null) {
    try {
      const socketService = require('./socketService');
      const attJson = attendance?.toJSON ? attendance.toJSON() : attendance;
      const shiftSummary = precomputedShiftSummary || await this.getShiftSummaryForRecord(attendance, employee);
      socketService.emitShiftUpdated(user?._id, {
        userId: user?._id ? String(user._id) : null,
        employeeId: employee?.employeeId || null,
        ...shiftSummary,
        shiftSummary,
        attendance: attJson
      });
    } catch (_) {
      // Non-fatal: realtime broadcast failure must never block attendance persistence
    }
  }

  /**
   * Returns current day's attendance + shift status summary for the authenticated user.
   */
  async getTodayShiftStatus(user) {
    const employee = await this.getEmployeeForSelfAction(user, { autoCreate: false });
    const today = new Date();
    const schedule = employee?.department ? await getScheduleForDepartment(employee.department, today) : null;

    if (!employee) {
      const shiftSummary = this.buildShiftSummary(null, schedule, null);
      return {
        ...shiftSummary,
        shiftSummary,
        attendance: null
      };
    }

    const tz = schedule ? (schedule.timeZone || schedule.timezone || 'Asia/Kolkata') : 'Asia/Kolkata';
    const todayMidnight = getUtcDateForKey(getDateKey(today, tz));
    const todayEnd = new Date(todayMidnight.getTime() + 24 * 60 * 60 * 1000 - 1);

    let todayAttendance = await Attendance.findOne({
      employee: employee._id,
      date: { $gte: todayMidnight, $lte: todayEnd }
    }).lean();

    if (!todayAttendance && !schedule) {
      const utcMidnight = getMidnightToday(today);
      const utcEnd = new Date(utcMidnight.getTime() + 24 * 60 * 60 * 1000 - 1);
      todayAttendance = await Attendance.findOne({
        employee: employee._id,
        date: { $gte: utcMidnight, $lte: utcEnd }
      }).lean();
    }

    if (todayAttendance?.activeBreak?.breakType && !todayAttendance.checkOut) {
      try {
        const hrNotificationService = require('./hrNotificationService');
        await hrNotificationService.checkAttendanceBreakOvertimeOnStatus(todayAttendance, employee, today);
      } catch (_) {
        // Non-fatal: overtime notification check must never fail shift status lookup
      }
    }

    const formattedAttendance = todayAttendance ? await this._formatAttendanceRecord(todayAttendance, employee) : null;
    const shiftSummary = this.buildShiftSummary(todayAttendance, schedule, employee);

    return {
      ...shiftSummary,
      shiftSummary,
      attendance: formattedAttendance
    };
  }

  /**
   * Staff Dashboard stats & information
   */
  async getDashboard(user) {
    const employee = await this.getEmployeeOrThrow(user);
    const schedule = await getScheduleForDepartment(employee.department);
    const today = new Date();
    const todayMidnight = schedule ? getUtcDateForKey(getDateKey(today, schedule.timeZone)) : getMidnightToday(today);
    const todayEnd = new Date(todayMidnight.getTime() + 24 * 60 * 60 * 1000 - 1);

    // Check today's attendance
    const todayAttendance = await Attendance.findOne({
      employee: employee._id,
      date: { $gte: todayMidnight, $lte: todayEnd }
    });

    // Attendance summary for current month
    const startOfMonth = new Date(Date.UTC(new Date().getUTCFullYear(), new Date().getUTCMonth(), 1));
    const attendanceStats = await Attendance.aggregate([
      {
        $match: {
          employee: employee._id,
          date: { $gte: startOfMonth }
        }
      },
      {
        $group: {
          _id: '$status',
          count: { $sum: 1 },
          totalHours: { $sum: '$workingHours' }
        }
      }
    ]);

    const attendanceSummary = {
      presentDays: 0,
      halfDays: 0,
      absentDays: 0,
      totalHours: 0
    };

    attendanceStats.forEach((stat) => {
      if (stat._id === 'PRESENT') attendanceSummary.presentDays = stat.count;
      if (stat._id === 'HALF_DAY') attendanceSummary.halfDays = stat.count;
      if (stat._id === 'ABSENT') attendanceSummary.absentDays = stat.count;
      attendanceSummary.totalHours += stat.totalHours;
    });
    attendanceSummary.totalHours = Math.round(attendanceSummary.totalHours * 100) / 100;

    // Leave counts and latest leave request
    const [pendingLeaves, approvedLeaves, latestLeaveDoc] = await Promise.all([
      Leave.countDocuments({ employee: employee._id, status: 'PENDING' }),
      Leave.countDocuments({ employee: employee._id, status: 'APPROVED' }),
      Leave.findOne({ employee: employee._id })
        .populate('employee', 'employeeId firstName lastName department designation email')
        .populate('approvedBy', 'firstName lastName email')
        .populate('document')
        .sort({ createdAt: -1 })
        .lean()
    ]);

    const latestLeave = latestLeaveDoc ? enrichLeaveResponse(latestLeaveDoc, 'staff', employee) : null;

    return {
      employee: {
        id: employee._id,
        employeeId: employee.employeeId,
        firstName: employee.firstName,
        lastName: employee.lastName,
        email: employee.email,
        department: employee.department,
        designation: employee.designation,
        status: employee.status,
        profileImage: employee.profileImage
      },
      todayAttendance: todayAttendance || null,
      attendanceSummary,
      pendingLeaves,
      approvedLeaves,
      latestLeave
    };
  }

  /**
   * Get own employee profile
   */
  async getProfile(user) {
    const employee = await Employee.findOne({ user: user._id }).populate('user', 'role isActive lastLogin');
    if (!employee) {
      throw new AppError('Employee profile not found', 404);
    }
    return employee;
  }

  /**
   * Update own employee profile (restricted fields)
   */
  async updateProfile(user, updateData) {
    const employee = await this.getEmployeeOrThrow(user);

    // Only allow updating safe fields
    const allowedFields = ['phone', 'address', 'city', 'state', 'country', 'profileImage', 'emergencyContact', 'dateOfBirth'];
    const userUpdates = {};

    allowedFields.forEach((field) => {
      if (updateData[field] !== undefined) {
        employee[field] = updateData[field];

        if (field === 'phone') userUpdates.phone = updateData[field];
        if (field === 'profileImage') userUpdates.profileImage = updateData[field];
      }
    });

    await employee.save();

    if (Object.keys(userUpdates).length > 0) {
      await User.findByIdAndUpdate(user._id, userUpdates);
    }

    return await Employee.findById(employee._id).populate('user', 'role isActive');
  }

  /**
   * Attendance check-in
   */
  async checkIn(user, remarksOrOptions = '', checkIn = new Date()) {
    let remarks = '';
    let requestedWorkMode = null;
    if (remarksOrOptions && typeof remarksOrOptions === 'object' && !(remarksOrOptions instanceof Date)) {
      remarks = remarksOrOptions.remarks || '';
      requestedWorkMode = remarksOrOptions.workMode || remarksOrOptions.work_mode || remarksOrOptions.mode || null;
      if (remarksOrOptions.checkIn) {
        checkIn = remarksOrOptions.checkIn;
      }
    } else if (typeof remarksOrOptions === 'string') {
      remarks = remarksOrOptions;
    }

    const employee = await this.getEmployeeForSelfAction(user, { autoCreate: true });

    if (employee.status !== 'ACTIVE') {
      throw new AppError(`Cannot check in. Employee status is currently: ${employee.status}`, 400);
    }

    const schedule = await getScheduleForDepartment(employee.department, checkIn);
    if (!(checkIn instanceof Date) || Number.isNaN(checkIn.getTime())) {
      throw new AppError('Invalid check-in timestamp', 400);
    }
    const tz = schedule ? (schedule.timeZone || schedule.timezone || 'Asia/Kolkata') : null;
    // Without a configured schedule, retain the legacy UTC workday and do not infer lateness.
    const date = schedule ? getUtcDateForKey(getDateKey(checkIn, tz)) : getMidnightToday(checkIn);
    const dayEnd = new Date(date.getTime() + 24 * 60 * 60 * 1000 - 1);

    // Check if attendance already recorded today
    const existingAttendance = await Attendance.findOne({
      employee: employee._id,
      date: { $gte: date, $lte: dayEnd }
    });

    if (existingAttendance) {
      throw new AppError('You have already checked in for today', 400);
    }

    const classification = classifyCheckIn(checkIn, schedule);
    const isLate = Boolean(classification.isLate ?? classification.late);
    const minutesLate = Number(classification.minutesLate) || 0;
    const scheduleStatus = classification.scheduleConfigured ? 'CONFIGURED' : 'UNCONFIGURED';
    const scheduleSnapshot = classification.scheduleSnapshot || null;
    const workMode = normalizeAttendanceWorkMode(requestedWorkMode, employee.workMode || null);

    const attendance = new Attendance({
      employee: employee._id,
      date,
      checkIn,
      workMode,
      status: 'PRESENT',
      ...classification,
      late: isLate,
      isLate,
      minutesLate,
      scheduleStatus,
      scheduleSnapshot,
      remarks: remarks || ''
    });

    await attendance.save();
    await this._emitShiftRealtime(user, attendance, employee);
    return attendance;
  }

  /**
   * Attendance check-out
   */
  async checkOut(user, remarksOrOptions = '') {
    let remarks = '';
    let requestedWorkMode = null;
    if (remarksOrOptions && typeof remarksOrOptions === 'object') {
      remarks = remarksOrOptions.remarks || '';
      requestedWorkMode = remarksOrOptions.workMode || remarksOrOptions.work_mode || remarksOrOptions.mode || null;
    } else if (typeof remarksOrOptions === 'string') {
      remarks = remarksOrOptions;
    }

    const employee = await this.getEmployeeForSelfAction(user, { autoCreate: false });
    if (!employee) {
      throw new AppError('Cannot check out before checking in for today', 400);
    }
    const today = new Date();
    const schedule = await getScheduleForDepartment(employee.department, today);
    const tz = schedule ? (schedule.timeZone || schedule.timezone || 'Asia/Kolkata') : null;
    const todayMidnight = schedule ? getUtcDateForKey(getDateKey(today, tz)) : getMidnightToday(today);
    const todayEnd = new Date(todayMidnight.getTime() + 24 * 60 * 60 * 1000 - 1);

    const attendance = await Attendance.findOne({
      employee: employee._id,
      date: { $gte: todayMidnight, $lte: todayEnd }
    });

    if (!attendance || !attendance.checkIn) {
      throw new AppError('Cannot check out before checking in for today', 400);
    }

    if (attendance.checkOut) {
      throw new AppError('You have already checked out for today', 400);
    }

    const checkOutTime = new Date();
    attendance.checkOut = checkOutTime;

    if (requestedWorkMode && !attendance.workMode) {
      attendance.workMode = normalizeAttendanceWorkMode(requestedWorkMode, attendance.workMode);
    }

    // If a break is still active at check-out, automatically close it
    let autoClosedBreak = null;
    if (attendance.activeBreak) {
      const activeBreakId = attendance.activeBreak.breakId;
      let targetBreak = activeBreakId ? attendance.breaks.id(activeBreakId) : null;
      if (!targetBreak) {
        targetBreak = attendance.breaks.find(b => !b.endTime);
      }
      if (targetBreak) {
        targetBreak.endTime = checkOutTime;
        const diffMs = Math.max(0, checkOutTime.getTime() - new Date(targetBreak.startTime).getTime());
        targetBreak.durationMinutes = Math.max(1, Math.round(diffMs / 60000));
        autoClosedBreak = targetBreak;
      }
      attendance.totalBreakMinutes = attendance.breaks.reduce((sum, b) => sum + (b.durationMinutes || 0), 0);
      attendance.activeBreak = null;
      attendance.breakStartedAt = null;
    }

    // Calculate working hours net of break time
    const diffMs = checkOutTime.getTime() - attendance.checkIn.getTime();
    const breakMs = (attendance.totalBreakMinutes || 0) * 60 * 1000;
    const netWorkedMs = Math.max(0, diffMs - breakMs);
    const hours = Math.max(0, netWorkedMs / (1000 * 60 * 60));
    attendance.workingHours = Math.round(hours * 100) / 100;

    // Optional status update based on hours (only if not late)
    if (attendance.workingHours < 4 && !attendance.isLate && attendance.status !== 'LATE') {
      attendance.status = 'HALF_DAY';
    }

    if (remarks) {
      attendance.remarks = attendance.remarks ? `${attendance.remarks} | ${remarks}` : remarks;
    }

    await attendance.save();
    if (autoClosedBreak) {
      try {
        const hrNotificationService = require('./hrNotificationService');
        await hrNotificationService.notifyBreakOvertimeIfExceeded({
          attendance,
          employee,
          breakItem: autoClosedBreak,
          now: checkOutTime,
          isEnded: true
        });
      } catch (_) {
        // Non-fatal: overtime notification failure must never block checkout
      }
    }
    await this._emitShiftRealtime(user, attendance, employee);
    return attendance;
  }

  /**
   * Start a staff break (tea_break_1, lunch, tea_break_2 / Tea Break 1, Lunch Break, Tea Break 2)
   */
  async startBreak(user, body = {}) {
    const employee = await this.getEmployeeForSelfAction(user, { autoCreate: false });
    if (!employee) {
      throw new AppError('Cannot start break before checking in for today', 400);
    }

    if (employee.status !== 'ACTIVE') {
      throw new AppError(`Cannot start break. Employee status is currently: ${employee.status}`, 400);
    }

    let attendance;
    if (body.attendanceId) {
      if (!mongoose.Types.ObjectId.isValid(body.attendanceId)) {
        throw new AppError('Invalid attendance ID format', 400);
      }
      attendance = await Attendance.findById(body.attendanceId);
      if (!attendance) {
        throw new AppError('Attendance record not found', 404);
      }
      if (attendance.employee.toString() !== employee._id.toString()) {
        throw new AppError('Unauthorized: attendance record belongs to another employee', 403);
      }
    } else {
      const schedule = await getScheduleForDepartment(employee.department);
      const tz = schedule ? (schedule.timeZone || schedule.timezone || 'Asia/Kolkata') : 'Asia/Kolkata';
      const now = new Date();
      const todayMidnight = schedule ? getUtcDateForKey(getDateKey(now, tz)) : getMidnightToday(now);
      const todayEnd = new Date(todayMidnight.getTime() + 24 * 60 * 60 * 1000 - 1);

      attendance = await Attendance.findOne({
        employee: employee._id,
        date: { $gte: todayMidnight, $lte: todayEnd }
      });

      if (!attendance) {
        attendance = await Attendance.findOne({
          employee: employee._id,
          checkIn: { $ne: null },
          checkOut: null
        }).sort({ checkIn: -1 });
      }
    }

    if (!attendance || !attendance.checkIn) {
      throw new AppError('Cannot start break before checking in for today', 400);
    }

    if (attendance.checkOut) {
      throw new AppError('Cannot start break after checking out for today', 400);
    }

    // Check if another break is currently active
    if (attendance.activeBreak && attendance.activeBreak.breakType) {
      throw new AppError(`Cannot start a new break while ${attendance.activeBreak.breakType} is currently active`, 400);
    }

    const rawType = body.canonicalBreakType || body.breakType || body.type || body.breakName || body.name;
    const { normalizeBreakType, areBreaksEquivalent } = require('../validators/staffValidator');
    const breakType = normalizeBreakType(rawType);

    if (!breakType) {
      throw new AppError('Invalid break type. Supported types: tea_break_1, lunch, tea_break_2.', 400);
    }

    // Prevent duplicate starts for the same break type today
    const alreadyTaken = attendance.breaks.some(b => areBreaksEquivalent(b.breakType, breakType));
    if (alreadyTaken) {
      throw new AppError(`${breakType} has already been taken today`, 400);
    }

    const now = new Date();
    const breakItem = {
      breakType,
      startTime: now,
      endTime: null,
      durationMinutes: 0,
      remarks: (body.remarks || '').trim()
    };

    attendance.breaks.push(breakItem);
    const addedBreak = attendance.breaks[attendance.breaks.length - 1];

    attendance.activeBreak = {
      breakType,
      startTime: now,
      breakId: addedBreak._id
    };
    attendance.breakStartedAt = now;

    await attendance.save();

    const attendanceJson = attendance.toJSON ? attendance.toJSON() : attendance.toObject();
    const shiftSummary = await this.getShiftSummaryForRecord(attendance, employee);
    await this._emitShiftRealtime(user, attendance, employee, shiftSummary);
    return {
      ...attendanceJson,
      breakId: addedBreak._id.toString(),
      id: addedBreak._id.toString(),
      attendanceId: attendance._id.toString(),
      breakType: addedBreak.breakType,
      type: addedBreak.breakType,
      startTime: addedBreak.startTime.toISOString(),
      endTime: null,
      durationMinutes: 0,
      durationSeconds: 0,
      shiftStatus: shiftSummary.shiftStatus,
      shiftStatusLabel: shiftSummary.shiftStatusLabel,
      shiftWindow: shiftSummary.shiftWindow,
      duration: shiftSummary.duration,
      shiftSummary,
      attendance: attendanceJson
    };
  }

  /**
   * End the active staff break
   */
  async endBreak(user, body = {}) {
    const employee = await this.getEmployeeForSelfAction(user, { autoCreate: false });
    if (!employee) {
      throw new AppError('Cannot end break before checking in for today', 400);
    }

    let attendance;
    if (body.attendanceId) {
      if (!mongoose.Types.ObjectId.isValid(body.attendanceId)) {
        throw new AppError('Invalid attendance ID format', 400);
      }
      attendance = await Attendance.findById(body.attendanceId);
      if (!attendance) {
        throw new AppError('Attendance record not found', 404);
      }
      if (attendance.employee.toString() !== employee._id.toString()) {
        throw new AppError('Unauthorized: attendance record belongs to another employee', 403);
      }
    } else {
      const schedule = await getScheduleForDepartment(employee.department);
      const tz = schedule ? (schedule.timeZone || schedule.timezone || 'Asia/Kolkata') : 'Asia/Kolkata';
      const now = new Date();
      const todayMidnight = schedule ? getUtcDateForKey(getDateKey(now, tz)) : getMidnightToday(now);
      const todayEnd = new Date(todayMidnight.getTime() + 24 * 60 * 60 * 1000 - 1);

      attendance = await Attendance.findOne({
        employee: employee._id,
        date: { $gte: todayMidnight, $lte: todayEnd }
      });

      if (!attendance) {
        attendance = await Attendance.findOne({
          employee: employee._id,
          checkIn: { $ne: null },
          checkOut: null
        }).sort({ checkIn: -1 });
      }
    }

    if (!attendance || !attendance.checkIn) {
      throw new AppError('Cannot end break before checking in for today', 400);
    }

    if (attendance.checkOut) {
      throw new AppError('Cannot end break after checking out for today', 400);
    }

    if (!attendance.activeBreak || !attendance.activeBreak.breakType) {
      throw new AppError('No active break found to end', 400);
    }

    const rawType = body.canonicalBreakType || body.breakType || body.type || body.breakName || body.name;
    const { normalizeBreakType, areBreaksEquivalent } = require('../validators/staffValidator');
    if (rawType) {
      const requestedBreakType = normalizeBreakType(rawType);
      if (requestedBreakType && !areBreaksEquivalent(requestedBreakType, attendance.activeBreak.breakType)) {
        throw new AppError(`Active break is ${attendance.activeBreak.breakType}, but requested to end ${requestedBreakType}`, 400);
      }
    }

    const activeBreakId = attendance.activeBreak.breakId;
    let targetBreak = activeBreakId ? attendance.breaks.id(activeBreakId) : null;
    if (!targetBreak) {
      targetBreak = attendance.breaks.find(b => areBreaksEquivalent(b.breakType, attendance.activeBreak.breakType) && !b.endTime);
    }

    if (!targetBreak) {
      throw new AppError('Could not find active break record to end', 400);
    }

    const now = new Date();
    targetBreak.endTime = now;
    const diffMs = Math.max(0, now.getTime() - new Date(targetBreak.startTime).getTime());
    targetBreak.durationMinutes = Math.max(1, Math.round(diffMs / 60000));
    const durationSeconds = Math.max(0, Math.round(diffMs / 1000));

    if (body.remarks && body.remarks.trim()) {
      targetBreak.remarks = targetBreak.remarks
        ? `${targetBreak.remarks} | ${body.remarks.trim()}`
        : body.remarks.trim();
    }

    attendance.totalBreakMinutes = attendance.breaks.reduce((sum, b) => sum + (b.durationMinutes || 0), 0);
    attendance.activeBreak = null;
    attendance.breakStartedAt = null;

    await attendance.save();

    const { getBreakAllowanceConfig } = require('../utils/breakAllowance');
    const allowanceCfg = getBreakAllowanceConfig(targetBreak.breakType);
    const overtimeMinutes = Math.max(0, targetBreak.durationMinutes - allowanceCfg.allowedMinutes);
    try {
      const hrNotificationService = require('./hrNotificationService');
      await hrNotificationService.notifyBreakOvertimeIfExceeded({
        attendance,
        employee,
        breakItem: targetBreak,
        now,
        isEnded: true
      });
    } catch (_) {
      // Non-fatal: overtime notification failure must never block ending break
    }

    const attendanceJson = attendance.toJSON ? attendance.toJSON() : attendance.toObject();
    const shiftSummary = await this.getShiftSummaryForRecord(attendance, employee);
    await this._emitShiftRealtime(user, attendance, employee, shiftSummary);
    return {
      ...attendanceJson,
      breakId: targetBreak._id.toString(),
      id: targetBreak._id.toString(),
      attendanceId: attendance._id.toString(),
      breakType: targetBreak.breakType,
      type: targetBreak.breakType,
      breakLabel: allowanceCfg.breakLabel,
      allowedMinutes: allowanceCfg.allowedMinutes,
      overtimeMinutes,
      startTime: targetBreak.startTime ? new Date(targetBreak.startTime).toISOString() : null,
      endTime: targetBreak.endTime ? new Date(targetBreak.endTime).toISOString() : null,
      durationMinutes: targetBreak.durationMinutes,
      durationSeconds,
      totalBreakMinutes: attendance.totalBreakMinutes,
      shiftStatus: shiftSummary.shiftStatus,
      shiftStatusLabel: shiftSummary.shiftStatusLabel,
      shiftWindow: shiftSummary.shiftWindow,
      duration: shiftSummary.duration,
      shiftSummary,
      attendance: attendanceJson
    };
  }

  async _formatAttendanceRecord(rec, employee) {
    const isLateRec = Boolean(rec.isLate || rec.status === 'LATE');
    let snapshot = rec.scheduleSnapshot || null;
    const hasSnapshot = Boolean(snapshot && (snapshot.scheduledCheckIn || snapshot.checkInTime));

    if (!hasSnapshot && employee?.department) {
      try {
        const effSched = await DepartmentSchedule.getEffectiveSchedule(employee.department, rec.date || rec.checkIn || new Date());
        if (effSched) {
          snapshot = {
            scheduleId: effSched._id,
            department: effSched.department,
            scheduledCheckIn: effSched.checkInTime,
            scheduledCheckOut: effSched.checkOutTime || '18:00',
            gracePeriodMinutes: typeof effSched.gracePeriodMinutes === 'number' ? effSched.gracePeriodMinutes : 0,
            timezone: effSched.timezone || effSched.timeZone || 'Asia/Kolkata'
          };
        }
      } catch (err) {
        // Fallback gracefully if department schedule lookup fails
      }
    }

    const scheduledCheckIn = rec.scheduledCheckIn || snapshot?.scheduledCheckIn || snapshot?.checkInTime || null;
    const scheduledCheckOut = rec.scheduledCheckOut || snapshot?.scheduledCheckOut || snapshot?.checkOutTime || (snapshot ? '18:00' : null);
    const scheduleTimeZone = rec.scheduleTimeZone || snapshot?.timezone || 'Asia/Kolkata';
    const gracePeriodMinutes = typeof rec.gracePeriodMinutes === 'number'
      ? rec.gracePeriodMinutes
      : (typeof snapshot?.gracePeriodMinutes === 'number' ? snapshot.gracePeriodMinutes : 0);
    const scheduleConfigured = Boolean(rec.scheduleConfigured || rec.scheduleStatus === 'CONFIGURED' || snapshot || scheduledCheckIn);

    const totalBreakMins = Number(rec.totalBreakMinutes) || (Array.isArray(rec.breaks) ? rec.breaks.reduce((s, b) => s + (b.durationMinutes || 0), 0) : 0);

    const formatBreakDurationStr = (mins = 0) => {
      const m = Number(mins) || 0;
      if (!m) return '0m';
      const hours = Math.floor(m / 60);
      const rem = m % 60;
      if (hours > 0 && rem > 0) return `${hours}h ${rem}m`;
      if (hours > 0) return `${hours}h`;
      return `${rem}m`;
    };

    const enrichedBreaks = (rec.breaks || []).map(b => {
      const bObj = typeof b.toObject === 'function' ? b.toObject() : { ...b };
      const startMs = b.startTime ? new Date(b.startTime).getTime() : 0;
      const endMs = b.endTime ? new Date(b.endTime).getTime() : 0;
      const nowMs = Date.now();
      const isActive = !b.endTime;
      const isCompleted = Boolean(b.endTime);
      const durationSeconds = isCompleted && startMs
        ? Math.max(0, Math.round((endMs - startMs) / 1000))
        : (startMs ? Math.max(0, Math.round((nowMs - startMs) / 1000)) : 0);
      const durationMins = typeof b.durationMinutes === 'number' && b.durationMinutes > 0
        ? b.durationMinutes
        : (durationSeconds ? Math.max(1, Math.round(durationSeconds / 60)) : 0);
      return {
        ...bObj,
        id: b._id ? b._id.toString() : (b.id ? b.id.toString() : ''),
        breakId: b._id ? b._id.toString() : (b.id ? b.id.toString() : ''),
        attendanceId: rec._id ? rec._id.toString() : '',
        breakType: b.breakType,
        type: b.breakType,
        startTime: b.startTime ? new Date(b.startTime).toISOString() : null,
        endTime: b.endTime ? new Date(b.endTime).toISOString() : null,
        durationMinutes: durationMins,
        durationSeconds,
        isActive,
        isCompleted,
        status: isActive ? 'ACTIVE' : 'COMPLETED',
        remarks: b.remarks || ''
      };
    });

    let workingHoursNum = Number(rec.workingHours) || 0;
    if (!workingHoursNum && rec.checkIn && rec.checkOut) {
      const diffMs = Math.max(0, new Date(rec.checkOut).getTime() - new Date(rec.checkIn).getTime() - totalBreakMins * 60 * 1000);
      workingHoursNum = Math.round((diffMs / (1000 * 60 * 60)) * 100) / 100;
    }

    let workedDuration = '0h';
    if (workingHoursNum > 0) {
      const workedHoursInt = Math.floor(workingHoursNum);
      const workedMinsInt = Math.round((workingHoursNum - workedHoursInt) * 60);
      workedDuration = workedMinsInt > 0 ? `${workedHoursInt}h ${workedMinsInt}m` : `${workedHoursInt}h`;
    } else if (rec.checkIn && !rec.checkOut) {
      const elapsedMs = Math.max(0, Date.now() - new Date(rec.checkIn).getTime() - totalBreakMins * 60 * 1000);
      const elHours = Math.floor(elapsedMs / (1000 * 60 * 60));
      const elMins = Math.floor((elapsedMs % (1000 * 60 * 60)) / (1000 * 60));
      workedDuration = elHours > 0 ? (elMins > 0 ? `${elHours}h ${elMins}m` : `${elHours}h`) : (elMins > 0 ? `${elMins}m` : '0h');
    }

    let sessionStatus = 'PENDING';
    if (rec.checkIn && rec.checkOut) {
      sessionStatus = 'COMPLETED';
    } else if (rec.checkIn) {
      sessionStatus = 'IN_PROGRESS';
    }

    const checkoutStatus = rec.checkOut ? 'Completed' : (rec.checkIn ? 'Pending' : 'Not Checked In');
    const activeBreakItem = enrichedBreaks.find(b => b.isActive) || null;

    return {
      ...rec,
      id: rec._id ? rec._id.toString() : '',
      staffId: employee._id ? employee._id.toString() : '',
      employeeId: employee.employeeId || '',
      date: rec.date ? new Date(rec.date).toISOString() : null,
      checkIn: rec.checkIn ? new Date(rec.checkIn).toISOString() : null,
      checkOut: rec.checkOut ? new Date(rec.checkOut).toISOString() : null,
      checkInTime: rec.checkIn ? new Date(rec.checkIn).toISOString() : null,
      checkOutTime: rec.checkOut ? new Date(rec.checkOut).toISOString() : null,
      checkInAt: rec.checkIn ? new Date(rec.checkIn).toISOString() : null,
      checkOutAt: rec.checkOut ? new Date(rec.checkOut).toISOString() : null,
      sessionStatus,
      checkoutStatus,
      status: rec.status || 'PRESENT',
      workMode: rec.workMode || null,
      workingHours: workingHoursNum,
      workedDuration,
      breakDuration: formatBreakDurationStr(totalBreakMins),
      totalBreakMinutes: totalBreakMins,
      totalBreakSeconds: totalBreakMins * 60,
      numberOfBreaks: enrichedBreaks.length,
      breaks: enrichedBreaks,
      activeBreak: rec.activeBreak || (activeBreakItem ? { breakType: activeBreakItem.breakType, startTime: activeBreakItem.startTime, breakId: activeBreakItem.id } : null),
      breakStartedAt: rec.breakStartedAt ? new Date(rec.breakStartedAt).toISOString() : (activeBreakItem?.startTime || null),
      department: employee.department || snapshot?.department || null,
      isLate: isLateRec,
      late: isLateRec,
      minutesLate: rec.minutesLate || 0,
      scheduleConfigured,
      scheduledCheckIn,
      scheduledCheckOut,
      scheduleTimeZone,
      timezone: scheduleTimeZone,
      gracePeriodMinutes,
      scheduleSnapshot: snapshot
    };
  }

  /**
   * View own attendance history
   */
  async getAttendanceHistory(user, { page = 1, limit = 20, startDate, endDate }) {
    page = Math.max(1, parseInt(page, 10));
    limit = Math.max(1, Math.min(100, parseInt(limit, 10)));

    const employee = await this.getEmployeeForSelfAction(user, { autoCreate: false });
    if (!employee) {
      return {
        attendance: [],
        pagination: { page, limit, total: 0, totalPages: 1 }
      };
    }

    const skip = (page - 1) * limit;

    const filter = { employee: employee._id };

    // Apply personal history cutoff (non-destructive "clear history" mechanism)
    if (employee.attendanceHistoryCutoff) {
      filter.$or = [
        { createdAt: { $gte: employee.attendanceHistoryCutoff } },
        { checkIn: { $gte: employee.attendanceHistoryCutoff } },
        { date: { $gt: employee.attendanceHistoryCutoff } }
      ];
    }

    if (startDate || endDate) {
      filter.date = filter.date || {};
      if (startDate) filter.date.$gte = new Date(startDate);
      if (endDate) {
        const end = new Date(endDate);
        end.setHours(23, 59, 59, 999);
        filter.date.$lte = end;
      }
    }

    const [rawAttendance, total] = await Promise.all([
      Attendance.find(filter)
        .sort({ date: -1, checkIn: -1 })
        .skip(skip)
        .limit(limit)
        .lean(),
      Attendance.countDocuments(filter)
    ]);

    const attendance = await Promise.all(rawAttendance.map(rec => this._formatAttendanceRecord(rec, employee)));

    const totalPages = Math.ceil(total / limit) || 1;

    return {
      attendance,
      pagination: { page, limit, total, totalPages }
    };
  }

  /**
   * Calculate annual leave balances per leave type for the authenticated user
   * (or specified employeeId/userId when requested by HR/SUPER_ADMIN).
   * Accounts for APPROVED leaves (respecting FULL_DAY working days & HALF_DAY = 0.5)
   * and PayrollConflict resolutions (conflicts resolved as PRESENT do not deduct leave balance).
   */
  async getLeaveBalances(user, { year = null, employeeId = null, userId = null, employeeDoc = null } = {}) {
    const PayrollConflict = require('../models/PayrollConflict');
    const isAdmin = ['HR', 'SUPER_ADMIN'].includes(user?.role);

    let employee = employeeDoc || null;
    if (!employee) {
      if (employeeId || userId) {
        if (employeeId) {
          const idTrim = String(employeeId).trim();
          if (mongoose.Types.ObjectId.isValid(idTrim)) {
            employee = await Employee.findOne({ $or: [{ _id: idTrim }, { user: idTrim }, { employeeId: idTrim.toUpperCase() }] });
          } else {
            employee = await Employee.findOne({ employeeId: idTrim.toUpperCase() });
          }
        } else if (userId) {
          if (!mongoose.Types.ObjectId.isValid(userId)) {
            throw new AppError('Invalid user ID format', 400);
          }
          employee = await Employee.findOne({ user: userId });
        }

        if (!isAdmin) {
          const ownEmployee = await this.getEmployeeForSelfAction(user, { autoCreate: false });
          const isOwn =
            (employee && ownEmployee && String(employee._id) === String(ownEmployee._id)) ||
            (userId && String(userId) === String(user._id));
          if (!isOwn) {
            throw new AppError('Forbidden: You can only view your own leave balance.', 403);
          }
        }

        if (!employee && !userId) {
          throw new AppError('Employee not found', 404);
        }
      } else {
        employee = await this.getEmployeeForSelfAction(user, { autoCreate: false });
      }
    }

    const targetYear = resolveLeaveTargetYear(year);

    const sickQuota = resolveEnvLeaveQuota('ANNUAL_SICK_LEAVE_QUOTA', 12);
    const casualQuota = Number.isFinite(Number(process.env.ANNUAL_CASUAL_LEAVE_QUOTA))
      ? Math.max(0, Number(process.env.ANNUAL_CASUAL_LEAVE_QUOTA))
      : (employee?.paidLeaveAllowance != null ? Math.max(0, Number(employee.paidLeaveAllowance) * 12) : 12);
    const medicalQuota = resolveEnvLeaveQuota('ANNUAL_MEDICAL_LEAVE_QUOTA', 12);
    const annualQuota = resolveEnvLeaveQuota('ANNUAL_EARNED_LEAVE_QUOTA', 12);

    const buckets = {
      SICK: { key: 'SICK', leaveType: 'SICK', label: 'Sick Leave', annualQuota: sickQuota, used: 0, pending: 0 },
      CASUAL: { key: 'CASUAL', leaveType: 'CASUAL', label: 'Paid / Casual Leave', annualQuota: casualQuota, used: 0, pending: 0 },
      MEDICAL: { key: 'MEDICAL', leaveType: 'MEDICAL', label: 'Medical Leave', annualQuota: medicalQuota, used: 0, pending: 0 },
      ANNUAL: { key: 'ANNUAL', leaveType: 'ANNUAL', label: 'Earned / Annual Leave', annualQuota: annualQuota, used: 0, pending: 0 },
      UNPAID: { key: 'UNPAID', leaveType: 'UNPAID', label: 'Unpaid Leave', annualQuota: null, used: 0, pending: 0 },
      OTHER: { key: 'OTHER', leaveType: 'OTHER', label: 'Other Leave', annualQuota: null, used: 0, pending: 0 }
    };

    let conflictAdjustedDays = 0;

    if (employee) {
      const yearStart = new Date(Date.UTC(targetYear, 0, 1, 0, 0, 0, 0));
      const yearEnd = new Date(Date.UTC(targetYear, 11, 31, 23, 59, 59, 999));
      const yearStartKey = `${targetYear}-01-01`;
      const yearEndKey = `${targetYear}-12-31`;

      const [leaves, presentConflicts] = await Promise.all([
        Leave.find({
          employee: employee._id,
          status: { $in: ['APPROVED', 'PENDING'] },
          startDate: { $lte: yearEnd },
          endDate: { $gte: yearStart }
        }).lean(),
        PayrollConflict.find({
          employee: employee._id,
          year: targetYear,
          status: 'RESOLVED',
          'resolution.decision': 'PRESENT'
        }).lean()
      ]);

      const consumedConflictKeys = new Set();
      const scheduleCache = new Map();

      for (const leave of leaves) {
        const contribution = await computeEffectiveLeaveContribution(leave, {
          yearStart,
          yearEnd,
          yearStartKey,
          yearEndKey,
          department: employee.department,
          presentConflicts,
          consumedConflictKeys,
          scheduleCache
        });
        const bucket = buckets[contribution.bucketKey] || buckets.OTHER;

        if (contribution.status === 'PENDING') {
          bucket.pending = Math.round((bucket.pending + contribution.daysInYear) * 100) / 100;
          continue;
        }

        conflictAdjustedDays = Math.round((conflictAdjustedDays + contribution.adjusted) * 100) / 100;
        bucket.used = Math.round((bucket.used + contribution.effectiveUsed) * 100) / 100;
      }
    }

    const formatEntry = (b) => {
      const available = b.annualQuota != null ? Math.max(0, Math.round((b.annualQuota - b.used) * 100) / 100) : null;
      return {
        key: b.key,
        leaveType: b.leaveType,
        label: b.label,
        annualQuota: b.annualQuota,
        quota: b.annualQuota,
        used: b.used,
        usedDays: b.used,
        pending: b.pending,
        pendingDays: b.pending,
        available,
        availableBalance: available,
        remaining: available
      };
    };

    const sickEntry = formatEntry(buckets.SICK);
    const casualEntry = formatEntry(buckets.CASUAL);
    const medicalEntry = formatEntry(buckets.MEDICAL);
    const annualEntry = formatEntry(buckets.ANNUAL);
    const unpaidEntry = formatEntry(buckets.UNPAID);
    const otherEntry = formatEntry(buckets.OTHER);

    const leaveTypes = [sickEntry, casualEntry, medicalEntry, annualEntry];
    if (unpaidEntry.used > 0 || unpaidEntry.pending > 0) leaveTypes.push(unpaidEntry);
    if (otherEntry.used > 0 || otherEntry.pending > 0) leaveTypes.push(otherEntry);

    const balances = {
      SICK: sickEntry,
      CASUAL: casualEntry,
      MEDICAL: medicalEntry,
      ANNUAL: annualEntry,
      UNPAID: unpaidEntry
    };
    if (otherEntry.used > 0 || otherEntry.pending > 0) {
      balances.OTHER = otherEntry;
    }

    const quotaBacked = [sickEntry, casualEntry, medicalEntry, annualEntry];
    const totalQuota = quotaBacked.reduce((sum, item) => sum + (item.annualQuota || 0), 0);
    const totalUsed = Math.round(quotaBacked.reduce((sum, item) => sum + item.used, 0) * 100) / 100;
    const totalPending = Math.round(Object.values(balances).reduce((sum, item) => sum + item.pending, 0) * 100) / 100;
    const totalAvailable = Math.round(quotaBacked.reduce((sum, item) => sum + (item.available || 0), 0) * 100) / 100;

    let organizationUsage = null;
    if (isAdmin && !employeeId && !userId) {
      organizationUsage = await this.getOrganizationLeaveUsage({ year: targetYear });
    }

    return {
      year: targetYear,
      employee: employee
        ? {
            id: employee._id.toString(),
            employeeId: employee.employeeId,
            name: `${employee.firstName || ''} ${employee.lastName || ''}`.trim(),
            department: employee.department
          }
        : {
            id: null,
            employeeId: null,
            name: `${user?.firstName || ''} ${user?.lastName || ''}`.trim(),
            department: user?.role === 'SUPER_ADMIN' ? 'Management' : 'Human Resources'
          },
      leaveTypes,
      balances,
      summary: {
        totalQuota,
        totalUsed,
        totalPending,
        totalAvailable,
        conflictAdjustedDays
      },
      ...(organizationUsage ? { organizationUsage } : {})
    };
  }

  /**
   * Aggregate live organization-wide leave usage across active employees per leave type
   * (SICK, CASUAL, MEDICAL, ANNUAL) for HR/Admin dashboard cards.
   */
  async getOrganizationLeaveUsage({ year = null } = {}) {
    const PayrollConflict = require('../models/PayrollConflict');
    const targetYear = resolveLeaveTargetYear(year);
    const yearStart = new Date(Date.UTC(targetYear, 0, 1, 0, 0, 0, 0));
    const yearEnd = new Date(Date.UTC(targetYear, 11, 31, 23, 59, 59, 999));
    const yearStartKey = `${targetYear}-01-01`;
    const yearEndKey = `${targetYear}-12-31`;

    const activeEmployees = await Employee.find({ isDeleted: { $ne: true } })
      .select('_id department')
      .lean();

    const empDeptMap = new Map();
    const employeeIds = [];
    for (const emp of activeEmployees) {
      empDeptMap.set(String(emp._id), emp.department || null);
      employeeIds.push(emp._id);
    }

    const usageMap = {};
    for (const cfg of CORE_LEAVE_TYPES) {
      usageMap[cfg.key] = {
        key: cfg.key,
        leaveType: cfg.key,
        label: cfg.label,
        employeesSet: new Set(),
        pendingEmployeesSet: new Set(),
        usedDays: 0,
        pendingDays: 0,
        requestsCount: 0
      };
    }

    if (employeeIds.length > 0) {
      const [leaves, presentConflicts] = await Promise.all([
        Leave.find({
          employee: { $in: employeeIds },
          status: { $in: ['APPROVED', 'PENDING'] },
          startDate: { $lte: yearEnd },
          endDate: { $gte: yearStart }
        }).lean(),
        PayrollConflict.find({
          employee: { $in: employeeIds },
          year: targetYear,
          status: 'RESOLVED',
          'resolution.decision': 'PRESENT'
        }).lean()
      ]);

      const conflictsByEmployee = new Map();
      for (const conflict of presentConflicts) {
        const empKey = String(conflict.employee || '');
        if (!empKey) continue;
        if (!conflictsByEmployee.has(empKey)) {
          conflictsByEmployee.set(empKey, []);
        }
        conflictsByEmployee.get(empKey).push(conflict);
      }

      const consumedConflictKeys = new Set();
      const scheduleCache = new Map();

      for (const leave of leaves) {
        const empKey = String(leave.employee || '');
        const contribution = await computeEffectiveLeaveContribution(leave, {
          yearStart,
          yearEnd,
          yearStartKey,
          yearEndKey,
          department: empDeptMap.get(empKey) || null,
          presentConflicts: conflictsByEmployee.get(empKey) || [],
          consumedConflictKeys,
          scheduleCache
        });

        const bucket = usageMap[contribution.bucketKey];
        if (!bucket) continue;

        if (contribution.status === 'PENDING') {
          if (contribution.daysInYear > 0) {
            bucket.pendingDays = Math.round((bucket.pendingDays + contribution.daysInYear) * 100) / 100;
            if (empKey) bucket.pendingEmployeesSet.add(empKey);
          }
          continue;
        }

        if (contribution.effectiveUsed > 0) {
          bucket.usedDays = Math.round((bucket.usedDays + contribution.effectiveUsed) * 100) / 100;
          bucket.requestsCount += 1;
          if (empKey) bucket.employeesSet.add(empKey);
        }
      }
    }

    const allApprovedEmployees = new Set();
    const byType = {};
    const leaveTypes = [];

    for (const cfg of CORE_LEAVE_TYPES) {
      const raw = usageMap[cfg.key];
      for (const id of raw.employeesSet) {
        allApprovedEmployees.add(id);
      }
      const entry = {
        key: raw.key,
        leaveType: raw.leaveType,
        label: raw.label,
        employeesCount: raw.employeesSet.size,
        employeeCount: raw.employeesSet.size,
        used: raw.usedDays,
        usedDays: raw.usedDays,
        pending: raw.pendingDays,
        pendingDays: raw.pendingDays,
        pendingEmployeesCount: raw.pendingEmployeesSet.size,
        requestsCount: raw.requestsCount
      };
      byType[cfg.key] = entry;
      leaveTypes.push(entry);
    }

    const totalUsedDays = Math.round(leaveTypes.reduce((sum, item) => sum + item.usedDays, 0) * 100) / 100;
    const totalPendingDays = Math.round(leaveTypes.reduce((sum, item) => sum + item.pendingDays, 0) * 100) / 100;

    return {
      year: targetYear,
      leaveTypes,
      byType,
      summary: {
        totalEmployeesOnLeave: allApprovedEmployees.size,
        totalUsedDays,
        totalPendingDays
      }
    };
  }

  /**
   * Apply for leave
   */
  async applyLeave(user, body, file = null) {
    const {
      leaveType,
      startDate,
      endDate,
      durationType = 'FULL_DAY',
      halfDaySession = null,
      reason,
      documentId,
      documentUrl,
      documentName,
      documentTitle,
      employeeId: requestedEmployeeId
    } = body;

    let employee;
    if (requestedEmployeeId && ['HR', 'SUPER_ADMIN'].includes(user.role)) {
      const idTrim = String(requestedEmployeeId).trim();
      if (mongoose.Types.ObjectId.isValid(idTrim)) {
        employee = await Employee.findOne({ $or: [{ _id: idTrim }, { employeeId: idTrim.toUpperCase() }] });
      } else {
        employee = await Employee.findOne({ employeeId: idTrim.toUpperCase() });
      }
      if (!employee) {
        throw new AppError('Specified employee not found', 404);
      }
    } else {
      employee = await this.getEmployeeForSelfAction(user, { autoCreate: true });
    }

    const start = new Date(startDate);
    const end = new Date(endDate);

    if (isNaN(start.getTime()) || isNaN(end.getTime())) {
      throw new AppError('Invalid start date or end date format', 400);
    }

    if (end < start) {
      throw new AppError('End date cannot be earlier than start date', 400);
    }

    const normalizedDurationType = String(durationType || 'FULL_DAY').trim().toUpperCase();
    if (!['FULL_DAY', 'HALF_DAY'].includes(normalizedDurationType)) {
      throw new AppError('Duration type must be FULL_DAY or HALF_DAY', 400);
    }

    let normalizedHalfDaySession = null;
    let totalDays = 1;
    let duration = 1;

    if (normalizedDurationType === 'HALF_DAY') {
      const sStr = String(startDate).slice(0, 10);
      const eStr = String(endDate).slice(0, 10);
      if (sStr !== eStr) {
        throw new AppError('Half-day leave must have the same start and end date', 400);
      }
      if (!halfDaySession || !['FORENOON', 'AFTERNOON'].includes(String(halfDaySession).trim().toUpperCase())) {
        throw new AppError('Half-day session is required and must be FORENOON or AFTERNOON', 400);
      }
      normalizedHalfDaySession = String(halfDaySession).trim().toUpperCase();
      totalDays = 0.5;
      duration = 0.5;
    } else {
      if (halfDaySession !== undefined && halfDaySession !== null && String(halfDaySession).trim() !== '') {
        throw new AppError('Full-day leave must not have a half-day session', 400);
      }

      // Calculate working days according to Tech (Mon-Fri) and Telecalling (Mon-Sat) rules
      const DepartmentSchedule = require('../models/DepartmentSchedule');
      const schedule = DepartmentSchedule.getEffectiveSchedule
        ? await DepartmentSchedule.getEffectiveSchedule(employee.department, start)
        : null;
      const workingDaysOfWeek = DepartmentSchedule.getWorkingDaysForSchedule
        ? DepartmentSchedule.getWorkingDaysForSchedule(schedule, employee.department)
        : [1, 2, 3, 4, 5, 6];
      const holidaysList = (DepartmentSchedule.getHolidaysForSchedule
        ? DepartmentSchedule.getHolidaysForSchedule(schedule)
        : []).map(h => String(h).slice(0, 10));

      let workingDaysCount = 0;
      const curr = new Date(start);
      while (curr <= end) {
        const dayOfWeek = curr.getDay();
        const y = curr.getFullYear();
        const m = String(curr.getMonth() + 1).padStart(2, '0');
        const d = String(curr.getDate()).padStart(2, '0');
        const dKey = `${y}-${m}-${d}`;

        if (workingDaysOfWeek.includes(dayOfWeek) && !holidaysList.includes(dKey)) {
          workingDaysCount++;
        }
        curr.setDate(curr.getDate() + 1);
      }

      const calendarDiff = Math.ceil((end - start) / (1000 * 60 * 60 * 24)) + 1;
      const calculatedWorkingDays = workingDaysCount > 0 ? workingDaysCount : Math.max(1, calendarDiff);
      totalDays = calculatedWorkingDays;
      duration = calculatedWorkingDays;
    }

    // Check for overlapping pending or approved leave requests
    const activeLeaves = await Leave.find({
      employee: employee._id,
      status: { $in: ['PENDING', 'APPROVED'] },
      startDate: { $lte: end },
      endDate: { $gte: start }
    });

    for (const existing of activeLeaves) {
      const isExistingHalf = existing.durationType === 'HALF_DAY';
      const isNewHalf = normalizedDurationType === 'HALF_DAY';

      if (!isExistingHalf || !isNewHalf) {
        throw new AppError(
          `You already have an active leave request (${existing.status}) overlapping with this date period`,
          409
        );
      }

      // Both are HALF_DAY: conflict only if on the exact same date and same session
      const existingDateStr = new Date(existing.startDate).toISOString().slice(0, 10);
      const newDateStr = start.toISOString().slice(0, 10);
      if (existingDateStr === newDateStr && existing.halfDaySession === normalizedHalfDaySession) {
        throw new AppError(
          `You already have an active ${existing.halfDaySession} half-day leave request (${existing.status}) for this date`,
          409
        );
      }
    }

    const normalizedLeaveType = normalizeLeaveType(leaveType);

    // Enforce medical proof requirement for Medical Leave
    const hasProof = Boolean(file || documentId || documentUrl);
    if (normalizedLeaveType === 'MEDICAL' && !hasProof) {
      throw new AppError('Medical proof document is required for Medical Leave', 400);
    }

    let attachedDocId = null;
    let finalDocUrl = null;
    let finalDocName = null;
    let attachmentObj = null;

    if (file) {
      const HRDocument = require('../models/HRDocument');
      const hrDoc = new HRDocument({
        employee: employee._id,
        employeeIdString: employee.employeeId || '',
        title: documentTitle || `${normalizedLeaveType === 'MEDICAL' ? 'Medical Certificate' : 'Leave Attachment'} - ${employee.firstName || ''} ${employee.lastName || ''}`.trim(),
        category: normalizedLeaveType === 'MEDICAL' ? 'Medical Certificate' : 'Other',
        description: reason || 'Leave attachment document',
        fileName: file.filename,
        originalName: file.originalname,
        filePath: `/uploads/documents/${file.filename}`,
        fileType: file.mimetype,
        fileSize: file.size,
        uploadedBy: `${employee.firstName || ''} ${employee.lastName || ''}`.trim() || 'Staff',
        uploadedByUserId: user._id,
        status: 'ACTIVE'
      });
      await hrDoc.save();

      attachedDocId = hrDoc._id;
      finalDocUrl = `/uploads/documents/${file.filename}`;
      finalDocName = file.originalname;
      attachmentObj = {
        fileName: file.filename,
        originalName: file.originalname,
        filePath: `/uploads/documents/${file.filename}`,
        fileType: file.mimetype,
        fileSize: file.size,
        fileUrl: `/uploads/documents/${file.filename}`
      };
    } else if (documentId) {
      const HRDocument = require('../models/HRDocument');
      const existingDoc = await HRDocument.findOne({ _id: documentId, employee: employee._id });
      if (!existingDoc) {
        throw new AppError('Specified document not found or does not belong to you', 400);
      }
      attachedDocId = existingDoc._id;
      finalDocUrl = existingDoc.filePath;
      finalDocName = existingDoc.originalName || existingDoc.fileName;
      attachmentObj = {
        fileName: existingDoc.fileName,
        originalName: existingDoc.originalName,
        filePath: existingDoc.filePath,
        fileType: existingDoc.fileType,
        fileSize: existingDoc.fileSize,
        fileUrl: existingDoc.filePath
      };
    } else if (documentUrl) {
      const fsModule = require('fs');
      const pathModule = require('path');
      const cleanPath = documentUrl.replace(/^\/?uploads\/documents\//, '');
      const fullPath = pathModule.join(__dirname, '..', 'uploads', 'documents', cleanPath);
      if (fsModule.existsSync(fullPath)) {
        finalDocUrl = `/uploads/documents/${cleanPath}`;
        finalDocName = documentName || pathModule.basename(cleanPath);
        const HRDocument = require('../models/HRDocument');
        let hrDoc = await HRDocument.findOne({ filePath: finalDocUrl, employee: employee._id });
        if (!hrDoc) {
          const ext = pathModule.extname(cleanPath).toLowerCase();
          const mimeType = ext === '.pdf' ? 'application/pdf' : (ext === '.png' ? 'image/png' : (ext === '.jpg' || ext === '.jpeg' ? 'image/jpeg' : 'application/octet-stream'));
          hrDoc = new HRDocument({
            employee: employee._id,
            employeeIdString: employee.employeeId || '',
            title: documentTitle || `${normalizedLeaveType === 'MEDICAL' ? 'Medical Certificate' : 'Leave Attachment'} - ${employee.firstName || ''} ${employee.lastName || ''}`.trim(),
            category: normalizedLeaveType === 'MEDICAL' ? 'Medical Certificate' : 'Other',
            description: reason || 'Leave attachment document',
            fileName: cleanPath,
            originalName: finalDocName,
            filePath: finalDocUrl,
            fileType: mimeType,
            fileSize: fsModule.statSync(fullPath).size,
            uploadedBy: `${employee.firstName || ''} ${employee.lastName || ''}`.trim() || 'Staff',
            uploadedByUserId: user._id,
            status: 'ACTIVE'
          });
          await hrDoc.save();
        }
        attachedDocId = hrDoc._id;
        attachmentObj = {
          fileName: cleanPath,
          originalName: finalDocName,
          filePath: finalDocUrl,
          fileType: hrDoc.fileType || 'application/pdf',
          fileSize: hrDoc.fileSize || fsModule.statSync(fullPath).size,
          fileUrl: finalDocUrl
        };
      } else {
        throw new AppError('The specified document URL does not correspond to an uploaded server document', 400);
      }
    }

    const leave = new Leave({
      employee: employee._id,
      leaveType: normalizedLeaveType,
      durationType: normalizedDurationType,
      halfDaySession: normalizedHalfDaySession,
      totalDays,
      duration,
      startDate: start,
      endDate: end,
      reason,
      status: 'PENDING',
      document: attachedDocId,
      documentUrl: finalDocUrl,
      documentName: finalDocName || (documentName ? String(documentName).trim() : null),
      attachment: attachmentObj
    });

    await leave.save();

    try {
      const socketService = require('./socketService');
      socketService.emitLeaveApplied({
        leaveId: leave._id.toString(),
        employeeId: employee.employeeId,
        employeeName: `${employee.firstName || ''} ${employee.lastName || ''}`.trim(),
        leaveType: leave.leaveType,
        startDate: leave.startDate,
        endDate: leave.endDate,
        daysCount: leave.totalDays ?? leave.duration ?? 1,
        status: leave.status,
        reason: leave.reason || ''
      });
    } catch (_) {}

    const rolePrefix = ['HR', 'SUPER_ADMIN'].includes(user?.role) ? 'hr' : 'staff';
    const enrichedLeave = enrichLeaveResponse(leave, rolePrefix, employee);
    const leaveBalances = await this.getLeaveBalances(user, {
      year: start.getUTCFullYear(),
      employeeDoc: employee
    });

    return {
      ...enrichedLeave,
      leaveBalances,
      balances: leaveBalances.balances
    };
  }

  /**
   * View own leave requests
   */
  async getLeaves(user, { page = 1, limit = 20, status, leaveType } = {}) {
    page = Math.max(1, parseInt(page, 10));
    limit = Math.max(1, Math.min(100, parseInt(limit, 10)));

    const employee = await this.getEmployeeForSelfAction(user, { autoCreate: false });
    if (!employee) {
      return {
        leaves: [],
        pagination: { page, limit, total: 0, totalPages: 1 }
      };
    }

    const skip = (page - 1) * limit;

    const filter = { employee: employee._id };
    if (status && typeof status === 'string' && status.trim().toLowerCase() !== 'all') {
      filter.status = status.trim().toUpperCase();
    }
    if (leaveType && typeof leaveType === 'string' && leaveType.trim().toLowerCase() !== 'all') {
      filter.leaveType = normalizeLeaveType(leaveType);
    }

    const [leaves, total] = await Promise.all([
      Leave.find(filter)
        .populate('employee', 'employeeId firstName lastName department designation email')
        .populate('approvedBy', 'firstName lastName')
        .populate('document')
        .sort({ createdAt: -1 })
        .skip(skip)
        .limit(limit)
        .lean(),
      Leave.countDocuments(filter)
    ]);

    const totalPages = Math.ceil(total / limit) || 1;

    return {
      leaves: enrichLeaveResponses(leaves, 'staff', employee),
      pagination: { page, limit, total, totalPages }
    };
  }

  /**
   * View single leave request (restricted to own)
   */
  async getLeaveById(user, leaveId) {
    if (!mongoose.Types.ObjectId.isValid(leaveId)) {
      throw new AppError('Invalid leave ID', 400);
    }

    const employee = await this.getEmployeeForSelfAction(user, { autoCreate: false });
    if (!employee) {
      throw new AppError('Leave request not found or access unauthorized', 404);
    }

    const leave = await Leave.findOne({
      _id: leaveId,
      employee: employee._id
    }).populate('employee', 'employeeId firstName lastName department designation email')
      .populate('approvedBy', 'firstName lastName email')
      .populate('document');

    if (!leave) {
      throw new AppError('Leave request not found or access unauthorized', 404);
    }

    return enrichLeaveResponse(leave, 'staff', employee);
  }

  /**
   * Cancel pending leave request
   */
  async cancelLeave(user, leaveId) {
    if (!mongoose.Types.ObjectId.isValid(leaveId)) {
      throw new AppError('Invalid leave ID', 400);
    }

    const employee = await this.getEmployeeForSelfAction(user, { autoCreate: false });
    if (!employee) {
      throw new AppError('Leave request not found or access unauthorized', 404);
    }

    const leave = await Leave.findOne({
      _id: leaveId,
      employee: employee._id
    });

    if (!leave) {
      throw new AppError('Leave request not found or access unauthorized', 404);
    }

    if (leave.status !== 'PENDING') {
      throw new AppError(`Cannot cancel leave request that is already ${leave.status}`, 400);
    }

    leave.status = 'CANCELLED';
    await leave.save();

    try {
      const socketService = require('./socketService');
      socketService.emitLeaveCancelled({
        leaveId: leave._id.toString(),
        employeeId: employee.employeeId,
        employeeName: `${employee.firstName || ''} ${employee.lastName || ''}`.trim(),
        leaveType: leave.leaveType,
        startDate: leave.startDate,
        endDate: leave.endDate,
        status: 'cancelled',
        reason: leave.reason || ''
      });
    } catch (_) {}

    return enrichLeaveResponse(leave, 'staff', employee);
  }

  /**
   * GET /api/staff/attendance/:attendanceId
   * Returns full detail for a single attendance record (own only).
   */
  async getAttendanceById(user, attendanceId) {
    const employee = await this.getEmployeeOrThrow(user);

    if (!mongoose.Types.ObjectId.isValid(attendanceId)) {
      throw new AppError('Invalid attendance ID format', 400);
    }

    const rec = await Attendance.findById(attendanceId).lean();

    if (!rec) {
      throw new AppError('Attendance record not found', 404);
    }

    // Ownership check — 404 to avoid leaking existence
    if (rec.employee.toString() !== employee._id.toString()) {
      throw new AppError('Attendance record not found', 404);
    }

    return await this._formatAttendanceRecord(rec, employee);
  }

  /**
   * DELETE /api/staff/attendance/history
   * Sets a personal cutoff so the staff member's StaffHub view no
   * longer shows records before "now".  Attendance documents are
   * never deleted; HR/admin queries remain unaffected.
   */
  async clearAttendanceHistory(user) {
    const employee = await this.getEmployeeOrThrow(user);

    // Set cutoff to right now.  Any record with date < cutoff is hidden
    // from getAttendanceHistory for this employee only.
    const cutoff = new Date();
    await Employee.findByIdAndUpdate(employee._id, {
      attendanceHistoryCutoff: cutoff
    });

    return { clearedAt: cutoff.toISOString() };
  }
}

module.exports = new StaffService();
