const attendanceRequestService = require('../services/attendanceRequestService');
const { sendSuccess } = require('../utils/response');

class AttendanceRequestController {
  async createRequest(req, res, next) {
    try {
      const request = await attendanceRequestService.createRequest(req.user, req.body);
      return sendSuccess(res, 'Attendance request submitted successfully', request, 201);
    } catch (err) {
      next(err);
    }
  }

  async getStaffRequests(req, res, next) {
    try {
      const requests = await attendanceRequestService.getStaffRequests(req.user);
      return sendSuccess(res, 'Staff attendance requests fetched successfully', requests);
    } catch (err) {
      next(err);
    }
  }

  async getAdminRequests(req, res, next) {
    try {
      const result = await attendanceRequestService.getAdminRequests(req.query);
      return sendSuccess(
        res,
        'Attendance requests fetched successfully',
        result.requests,
        200,
        {
          total: result.total,
          page: result.page,
          limit: result.limit,
          totalPages: result.totalPages
        }
      );
    } catch (err) {
      next(err);
    }
  }

  async approveRequest(req, res, next) {
    try {
      const request = await attendanceRequestService.resolveRequest(req.user, req.params.id, 'APPROVE');
      return sendSuccess(res, 'Attendance request approved successfully', request);
    } catch (err) {
      next(err);
    }
  }

  async rejectRequest(req, res, next) {
    try {
      const request = await attendanceRequestService.resolveRequest(req.user, req.params.id, 'REJECT', req.body.reason);
      return sendSuccess(res, 'Attendance request rejected successfully', request);
    } catch (err) {
      next(err);
    }
  }
}

module.exports = new AttendanceRequestController();
