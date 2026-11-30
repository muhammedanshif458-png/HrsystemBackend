const AttendanceRequest = require('../models/AttendanceRequest');
const Employee = require('../models/Employee');
const { AppError } = require('../middleware/errorMiddleware');

class AttendanceRequestService {
  async getEmployeeOrThrow(user) {
    const employee = await Employee.findOne({ user: user._id });
    if (!employee) {
      throw new AppError('Employee profile not found', 404);
    }
    return employee;
  }

  async createRequest(user, data) {
    const employee = await this.getEmployeeOrThrow(user);
    const { requestType, date, checkInTime, checkOutTime, reason } = data;

    if (!['CORRECTION', 'REGULARISATION'].includes(String(requestType || '').toUpperCase())) {
      throw new AppError('Invalid request type. Must be CORRECTION or REGULARISATION.', 400);
    }

    if (!date || !date.trim()) {
      throw new AppError('Date is required.', 400);
    }

    if (!reason || !reason.trim()) {
      throw new AppError('Reason is required.', 400);
    }

    const request = new AttendanceRequest({
      employee: employee._id,
      requestType: requestType.toUpperCase(),
      date: date.trim(),
      checkInTime: checkInTime ? String(checkInTime).trim() : null,
      checkOutTime: checkOutTime ? String(checkOutTime).trim() : null,
      reason: reason.trim(),
      status: 'PENDING'
    });

    await request.save();
    return await AttendanceRequest.findById(request._id).populate('employee', 'firstName lastName name employeeId department designation');
  }

  async getStaffRequests(user) {
    const employee = await this.getEmployeeOrThrow(user);
    return await AttendanceRequest.find({ employee: employee._id })
      .sort({ createdAt: -1 })
      .populate('employee', 'firstName lastName name employeeId department designation');
  }

  async getAdminRequests(query = {}) {
    const { status, requestType, employeeId, page = 1, limit = 50 } = query;
    const filter = {};

    if (status && status !== 'all') {
      filter.status = status.toUpperCase();
    }
    if (requestType && requestType !== 'all') {
      filter.requestType = requestType.toUpperCase();
    }
    if (employeeId) {
      filter.employee = employeeId;
    }

    const pageNum = Math.max(1, parseInt(page, 10) || 1);
    const limitNum = Math.max(1, Math.min(100, parseInt(limit, 10) || 50));
    const skip = (pageNum - 1) * limitNum;

    const [requests, total] = await Promise.all([
      AttendanceRequest.find(filter)
        .sort({ createdAt: -1 })
        .skip(skip)
        .limit(limitNum)
        .populate('employee', 'firstName lastName name employeeId department designation')
        .populate('resolvedBy', 'name email role'),
      AttendanceRequest.countDocuments(filter)
    ]);

    const totalPages = Math.ceil(total / limitNum) || 1;

    return {
      requests,
      total,
      page: pageNum,
      totalPages,
      limit: limitNum
    };
  }

  async resolveRequest(adminUser, requestId, action, rejectionReason = '') {
    const request = await AttendanceRequest.findById(requestId).populate('employee', 'name employeeId department designation');
    if (!request) {
      throw new AppError('Attendance request not found', 404);
    }

    if (request.status !== 'PENDING') {
      throw new AppError(`Cannot resolve request that is already ${request.status}`, 400);
    }

    const normAction = String(action || '').toUpperCase();
    if (!['APPROVE', 'REJECT'].includes(normAction)) {
      throw new AppError('Action must be APPROVE or REJECT', 400);
    }

    request.status = normAction === 'APPROVE' ? 'APPROVED' : 'REJECTED';
    request.resolvedBy = adminUser._id;
    request.resolvedAt = new Date();
    if (normAction === 'REJECT') {
      request.rejectionReason = String(rejectionReason || '').trim();
    }

    await request.save();
    return request;
  }
}

module.exports = new AttendanceRequestService();
