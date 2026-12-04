const Attendance = require('../models/Attendance');
const Employee = require('../models/Employee');
const HRNotification = require('../models/HRNotification');
const socketService = require('./socketService');
const logger = require('../utils/logger');
const {
  MIN_BREAK_ALLOWANCE_MINUTES,
  getBreakAllowanceConfig
} = require('../utils/breakAllowance');

class HRNotificationService {
  formatNotification(doc, userId = null) {
    if (!doc) return null;
    const obj = typeof doc.toObject === 'function' ? doc.toObject() : doc;
    const readByList = Array.isArray(obj.readBy) ? obj.readBy : [];
    const isRead = userId
      ? readByList.some(id => String(id) === String(userId))
      : false;

    return {
      id: String(obj._id),
      _id: String(obj._id),
      dedupeKey: obj.dedupeKey,
      type: obj.type || 'BREAK_OVERTIME',
      category: obj.category || 'attendance',
      title: obj.title,
      message: obj.message,
      attendanceId: obj.attendance ? String(obj.attendance) : null,
      employeeMongoId: obj.employee ? String(obj.employee) : null,
      employeeId: obj.employeeId || '',
      employeeName: obj.employeeName || '',
      department: obj.department || '',
      breakId: obj.breakId || '',
      breakType: obj.breakType || '',
      breakLabel: obj.breakLabel || '',
      allowedMinutes: Number(obj.allowedMinutes) || 0,
      actualMinutes: Number(obj.actualMinutes) || 0,
      overtimeMinutes: Number(obj.overtimeMinutes) || 0,
      status: obj.status || 'ACTIVE',
      startedAt: obj.startedAt ? new Date(obj.startedAt).toISOString() : null,
      endedAt: obj.endedAt ? new Date(obj.endedAt).toISOString() : null,
      triggeredAt: obj.triggeredAt
        ? new Date(obj.triggeredAt).toISOString()
        : (obj.createdAt ? new Date(obj.createdAt).toISOString() : new Date().toISOString()),
      timestamp: obj.triggeredAt
        ? new Date(obj.triggeredAt).toISOString()
        : (obj.createdAt ? new Date(obj.createdAt).toISOString() : new Date().toISOString()),
      routeTarget: obj.routeTarget || 'attendance',
      isRead,
      metadata: {
        ...(obj.metadata || {}),
        attendanceId: obj.attendance ? String(obj.attendance) : (obj.metadata?.attendanceId || null),
        breakId: obj.breakId || obj.metadata?.breakId || '',
        breakType: obj.breakType || obj.metadata?.breakType || '',
        breakLabel: obj.breakLabel || obj.metadata?.breakLabel || '',
        allowedMinutes: Number(obj.allowedMinutes) || 0,
        actualMinutes: Number(obj.actualMinutes) || 0,
        overtimeMinutes: Number(obj.overtimeMinutes) || 0,
        employeeId: obj.employeeId || '',
        employeeName: obj.employeeName || '',
        startedAt: obj.startedAt ? new Date(obj.startedAt).toISOString() : null,
        endedAt: obj.endedAt ? new Date(obj.endedAt).toISOString() : null,
        triggeredAt: obj.triggeredAt ? new Date(obj.triggeredAt).toISOString() : null,
        status: obj.status || 'ACTIVE'
      }
    };
  }

  _resolveBreakKey(attendance, breakItem) {
    if (breakItem?._id) return String(breakItem._id);
    if (attendance?.activeBreak?.breakId &&
        attendance.activeBreak.breakType === breakItem?.breakType) {
      return String(attendance.activeBreak.breakId);
    }
    const idx = Array.isArray(attendance?.breaks)
      ? attendance.breaks.indexOf(breakItem)
      : -1;
    return idx >= 0 ? `idx_${idx}` : String(breakItem?.breakType || 'break');
  }

  _buildMessage({ breakLabel, allowedMinutes, actualMinutes, overtimeMinutes }) {
    return `${breakLabel} exceeded ${allowedMinutes}m allowance (${actualMinutes}m taken — ${overtimeMinutes}m overtime)`;
  }

  /**
   * Checks a break against its per-type allowance (15m Tea / 30m Lunch) and persists +
   * broadcasts one deduplicated HR notification per (attendanceId, breakKey).
   */
  async notifyBreakOvertimeIfExceeded({
    attendance,
    employee = null,
    breakItem,
    now = new Date(),
    isEnded = false
  }) {
    if (!attendance?._id || !breakItem || !breakItem.startTime) {
      return { notified: false, exceeded: false };
    }

    const { category, breakLabel, allowedMinutes } = getBreakAllowanceConfig(breakItem.breakType);
    const startMs = new Date(breakItem.startTime).getTime();
    const endDate = isEnded && breakItem.endTime ? new Date(breakItem.endTime) : new Date(now);
    const endMs = endDate.getTime();
    const elapsedSeconds = Math.max(0, Math.floor((endMs - startMs) / 1000));

    // Completed breaks use saved rounded durationMinutes (if >= 1m above allowance);
    // active breaks trigger once whole elapsed minutes strictly cross allowedMinutes.
    const rawElapsedMinutes = isEnded && Number(breakItem.durationMinutes) > 0
      ? Number(breakItem.durationMinutes)
      : Math.floor(elapsedSeconds / 60);

    if (rawElapsedMinutes <= allowedMinutes) {
      return { notified: false, exceeded: false };
    }

    const actualMinutes = rawElapsedMinutes;
    const overtimeMinutes = Math.max(1, actualMinutes - allowedMinutes);

    let empDoc = employee;
    if (!empDoc || !empDoc.firstName) {
      const empIdRef = attendance.employee?._id || attendance.employee;
      if (empIdRef) {
        empDoc = await Employee.findById(empIdRef)
          .select('employeeId firstName lastName fullName department')
          .lean();
      }
    }

    const employeeName =
      empDoc?.fullName?.trim() ||
      `${empDoc?.firstName || ''} ${empDoc?.lastName || ''}`.trim() ||
      empDoc?.employeeId ||
      'Staff Member';
    const employeeIdStr = empDoc?.employeeId || '';
    const breakKey = this._resolveBreakKey(attendance, breakItem);
    const dedupeKey = `break_overtime:${String(attendance._id)}:${breakKey}`;
    const triggeredAt = new Date(now);
    const title = `Break Overtime Alert: ${employeeName}`;
    const message = this._buildMessage({
      breakLabel,
      allowedMinutes,
      actualMinutes,
      overtimeMinutes
    });

    const docPayload = {
      dedupeKey,
      type: 'BREAK_OVERTIME',
      category: 'attendance',
      title,
      message,
      attendance: attendance._id,
      employee: empDoc?._id || attendance.employee?._id || attendance.employee || null,
      employeeId: employeeIdStr,
      employeeName,
      department: empDoc?.department || attendance.scheduleSnapshot?.department || '',
      breakId: breakKey,
      breakType: breakItem.breakType || category,
      breakLabel,
      allowedMinutes,
      actualMinutes,
      overtimeMinutes,
      status: isEnded ? 'ENDED' : 'ACTIVE',
      startedAt: new Date(breakItem.startTime),
      endedAt: isEnded ? endDate : null,
      triggeredAt,
      routeTarget: 'attendance',
      metadata: {
        attendanceId: String(attendance._id),
        breakId: breakKey,
        breakType: breakItem.breakType || category,
        breakLabel,
        allowedMinutes,
        actualMinutes,
        overtimeMinutes,
        employeeId: employeeIdStr,
        employeeName,
        startedAt: new Date(breakItem.startTime).toISOString(),
        endedAt: isEnded ? endDate.toISOString() : null,
        triggeredAt: triggeredAt.toISOString(),
        status: isEnded ? 'ENDED' : 'ACTIVE'
      }
    };

    let createdDoc = null;
    let isNew = false;

    try {
      createdDoc = await HRNotification.create(docPayload);
      isNew = true;
    } catch (err) {
      if (err?.code !== 11000) {
        throw err;
      }
      // Already notified for this exact break instance — refresh end totals silently
      // without creating another notification or emitting duplicate alert spam.
      const existing = await HRNotification.findOne({ dedupeKey });
      if (existing && (isEnded || actualMinutes > (existing.actualMinutes || 0))) {
        existing.actualMinutes = Math.max(existing.actualMinutes || 0, actualMinutes);
        existing.overtimeMinutes = Math.max(1, existing.actualMinutes - allowedMinutes);
        existing.message = this._buildMessage({
          breakLabel,
          allowedMinutes,
          actualMinutes: existing.actualMinutes,
          overtimeMinutes: existing.overtimeMinutes
        });
        if (isEnded) {
          existing.status = 'ENDED';
          existing.endedAt = endDate;
        }
        existing.metadata = {
          ...(existing.metadata || {}),
          actualMinutes: existing.actualMinutes,
          overtimeMinutes: existing.overtimeMinutes,
          status: existing.status,
          endedAt: existing.endedAt ? existing.endedAt.toISOString() : null
        };
        await existing.save();
      }
      return {
        notified: false,
        exceeded: true,
        deduped: true,
        notification: existing ? this.formatNotification(existing) : null
      };
    }

    const dto = this.formatNotification(createdDoc);
    if (isNew && dto) {
      socketService.emitBreakOvertime(dto);
    }

    return {
      notified: true,
      exceeded: true,
      deduped: false,
      notification: dto
    };
  }

  /**
   * Evaluates a single attendance document's active break (if any) without blocking status reads.
   */
  async checkAttendanceBreakOvertimeOnStatus(attendance, employee = null, now = new Date()) {
    if (!attendance || attendance.checkOut || !attendance.activeBreak?.breakType) {
      return null;
    }
    const activeBreakId = attendance.activeBreak.breakId;
    let targetBreak = activeBreakId && typeof attendance.breaks?.id === 'function'
      ? attendance.breaks.id(activeBreakId)
      : null;
    if (!targetBreak && Array.isArray(attendance.breaks)) {
      targetBreak = attendance.breaks.find(
        b => !b.endTime && (String(b._id || '') === String(activeBreakId || '') || b.breakType === attendance.activeBreak.breakType)
      );
    }
    if (!targetBreak && attendance.activeBreak.startTime) {
      targetBreak = {
        _id: attendance.activeBreak.breakId || null,
        breakType: attendance.activeBreak.breakType,
        startTime: attendance.activeBreak.startTime,
        endTime: null
      };
    }
    if (!targetBreak) return null;

    return this.notifyBreakOvertimeIfExceeded({
      attendance,
      employee,
      breakItem: targetBreak,
      now,
      isEnded: false
    });
  }

  /**
   * Periodic & on-demand sweep for active breaks whose elapsed time has exceeded their allowance.
   */
  async sweepActiveOverdueBreaks(now = new Date()) {
    const minCutoff = new Date(new Date(now).getTime() - MIN_BREAK_ALLOWANCE_MINUTES * 60 * 1000);
    const activeBreakAttendances = await Attendance.find({
      checkIn: { $ne: null },
      checkOut: null,
      'activeBreak.breakType': { $ne: null },
      'activeBreak.startTime': { $lt: minCutoff }
    }).populate('employee', 'employeeId firstName lastName fullName department');

    let newlyNotified = 0;
    for (const attendance of activeBreakAttendances) {
      try {
        const res = await this.checkAttendanceBreakOvertimeOnStatus(
          attendance,
          attendance.employee,
          now
        );
        if (res?.notified) {
          newlyNotified += 1;
        }
      } catch (err) {
        logger.warn(`Break overtime sweep skipped attendance ${attendance?._id}: ${err.message}`);
      }
    }
    return { scanned: activeBreakAttendances.length, newlyNotified };
  }

  async getHRNotifications({
    page = 1,
    limit = 50,
    type = null,
    category = null,
    unreadOnly = false,
    userId = null
  } = {}) {
    const safePage = Math.max(1, parseInt(page, 10) || 1);
    const safeLimit = Math.max(1, Math.min(200, parseInt(limit, 10) || 50));
    const filter = {};

    if (type) {
      filter.type = String(type).trim().toUpperCase();
    }
    if (category) {
      filter.category = String(category).trim().toLowerCase();
    }
    if ((unreadOnly === true || unreadOnly === 'true') && userId) {
      filter.readBy = { $ne: userId };
    }

    const skip = (safePage - 1) * safeLimit;
    const [docs, total] = await Promise.all([
      HRNotification.find(filter)
        .sort({ triggeredAt: -1, createdAt: -1 })
        .skip(skip)
        .limit(safeLimit)
        .lean(),
      HRNotification.countDocuments(filter)
    ]);

    const notifications = docs.map(d => this.formatNotification(d, userId));
    return {
      notifications,
      pagination: {
        total,
        page: safePage,
        limit: safeLimit,
        totalPages: Math.max(1, Math.ceil(total / safeLimit))
      }
    };
  }

  async markAsRead(notificationId, userId) {
    if (!notificationId || !userId) return null;
    const doc = await HRNotification.findByIdAndUpdate(
      notificationId,
      { $addToSet: { readBy: userId } },
      { new: true }
    ).lean();
    return doc ? this.formatNotification(doc, userId) : null;
  }

  async markAllAsRead(userId) {
    if (!userId) return { modifiedCount: 0 };
    const result = await HRNotification.updateMany(
      { readBy: { $ne: userId } },
      { $addToSet: { readBy: userId } }
    );
    return { modifiedCount: result.modifiedCount || 0 };
  }
}

module.exports = new HRNotificationService();
