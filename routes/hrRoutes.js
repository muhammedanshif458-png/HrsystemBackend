const express = require('express');
const router = express.Router();
const hrController = require('../controllers/hrController');
const documentController = require('../controllers/documentController');
const payrollController = require('../controllers/payrollController');
const taskController = require('../controllers/taskController');
const chatController = require('../controllers/chatController');
const dailyUpdateController = require('../controllers/dailyUpdateController');
const attendanceRequestController = require('../controllers/attendanceRequestController');
const authMiddleware = require('../middleware/authMiddleware');
const roleMiddleware = require('../middleware/roleMiddleware');
const { documentUpload, leaveAttachmentUpload } = require('../middleware/documentUploadMiddleware');
const {
  createEmployeeValidator,
  updateEmployeeValidator,
  rejectLeaveValidator,
  mongoIdParamValidator,
  birthdaysValidator,
  hrDailyUpdatesQueryValidator,
  departmentScheduleValidator
} = require('../validators/hrValidator');
const {
  checkInValidator,
  checkOutValidator,
  breakStartValidator,
  breakEndValidator,
  applyLeaveValidator
} = require('../validators/staffValidator');


// Protect all HR routes with JWT authentication and HR/SUPER_ADMIN roles
router.use(authMiddleware, roleMiddleware('HR', 'SUPER_ADMIN'));

// Dashboard
router.get('/dashboard', hrController.getDashboard);

// HR Notifications (persisted alerts such as break overtime)
router.get('/notifications', hrController.getNotifications);
router.patch('/notifications/read-all', hrController.markAllNotificationsRead);
router.patch('/notifications/:id/read', mongoIdParamValidator, hrController.markNotificationRead);

// Departments & Schedules
router.get('/departments', hrController.getDepartments);
router.get('/departments/schedules', hrController.getDepartmentSchedules);
router.post('/departments/schedules', departmentScheduleValidator, hrController.createDepartmentSchedule);
router.get('/departments/:deptKey', hrController.getDepartmentByKey);
router.get('/departments/:deptKey/schedule', hrController.getDepartmentSchedule);
router.put('/departments/:deptKey/schedule', hrController.setDepartmentSchedule);
router.post('/departments/:deptKey/schedule', departmentScheduleValidator, hrController.createDepartmentSchedule);
router.get('/department-schedules', hrController.getDepartmentSchedules);
router.post('/department-schedules', departmentScheduleValidator, hrController.createDepartmentSchedule);

// Company-Wide Birthdays (Tech & Telecalling)
router.get('/birthdays', birthdaysValidator, hrController.getBirthdays);

// Employees CRUD
router.get('/employees', hrController.getEmployees);
router.get('/employees/:employeeId/login-history', hrController.getEmployeeLoginHistory);
router.post('/employees', createEmployeeValidator, hrController.createEmployee);
router.get('/employees/:id', hrController.getEmployeeById);
router.put('/employees/:id', updateEmployeeValidator, hrController.updateEmployee);
router.delete('/employees/:id', hrController.deleteEmployee);
router.patch('/employees/:id/status', hrController.updateStatus);
router.post('/employees/:id/deactivate', hrController.deactivateEmployee);
router.post('/employees/:id/reactivate', hrController.reactivateEmployee);
router.post('/employees/:id/restore', hrController.restoreEmployee);
router.post('/employees/:id/resign', hrController.resignEmployee);

// Salary management with history tracking
router.put('/employees/:id/salary', mongoIdParamValidator, hrController.updateSalary);
router.get('/employees/:id/leave-balance', mongoIdParamValidator, hrController.getLeaveBalance);

// HR Document Management endpoints
router.post('/employees/:id/documents', documentUpload.single('file'), documentController.uploadDocument);
router.get('/employees/:id/documents', documentController.getEmployeeDocuments);
router.get('/documents/:docId', documentController.getDocumentById);
router.put('/documents/:docId', documentUpload.single('file'), documentController.replaceDocument);
router.patch('/documents/:docId/archive', documentController.archiveDocument);
router.get('/documents/:docId/download', documentController.downloadDocument);

// Attendance & HR Self Shift Actions
router.get('/attendance', hrController.getAttendance);
router.get('/attendance/today', hrController.getMyShiftStatus);
router.get('/attendance/shift-status', hrController.getMyShiftStatus);
router.post('/attendance/check-in', checkInValidator, hrController.checkIn);
router.post('/attendance/check-out', checkOutValidator, hrController.checkOut);
router.post('/attendance/break-start', breakStartValidator, hrController.startBreak);
router.post('/attendance/break-end', breakEndValidator, hrController.endBreak);
router.post('/attendance/break/start', breakStartValidator, hrController.startBreak);
router.post('/attendance/break/end', breakEndValidator, hrController.endBreak);
router.post('/attendance/breaks/start', breakStartValidator, hrController.startBreak);
router.post('/attendance/breaks/end', breakEndValidator, hrController.endBreak);
router.post('/attendance/:attendanceId/breaks/start', breakStartValidator, hrController.startBreak);
router.post('/attendance/:attendanceId/breaks/end', breakEndValidator, hrController.endBreak);
router.get('/attendance/checked-out', hrController.getCheckedOutAttendance);
router.get('/attendance/checked-out/count', hrController.getCheckedOutAttendance);
router.get('/attendance/requests', attendanceRequestController.getAdminRequests);
router.patch('/attendance/requests/:id/approve', mongoIdParamValidator, attendanceRequestController.approveRequest);
router.put('/attendance/requests/:id/approve', mongoIdParamValidator, attendanceRequestController.approveRequest);
router.patch('/attendance/requests/:id/reject', mongoIdParamValidator, attendanceRequestController.rejectRequest);
router.put('/attendance/requests/:id/reject', mongoIdParamValidator, attendanceRequestController.rejectRequest);
router.post('/attendance/reclassify', hrController.reclassifyHistoricalAttendance);
router.get('/attendance/:employeeId', hrController.getAttendanceByEmployeeId);

// Leaves
router.get('/leaves', hrController.getLeaves);
router.post('/leaves', leaveAttachmentUpload, applyLeaveValidator, hrController.applyLeave);
router.get('/leaves/balance', hrController.getLeaveBalance);
router.get('/leaves/usage-summary', hrController.getLeaveUsageSummary);
router.get('/leave-balance', hrController.getLeaveBalance);
router.delete('/leaves/all', hrController.clearAllLeaves);
router.post('/leaves/clear-all', hrController.clearAllLeaves);
router.delete('/leaves', hrController.bulkDeleteLeaves);
router.post('/leaves/bulk-delete', hrController.bulkDeleteLeaves);
router.get('/leaves/:id', mongoIdParamValidator, hrController.getLeaveById);
router.delete('/leaves/:id', mongoIdParamValidator, hrController.deleteLeaveById);
router.put('/leaves/:id/approve', mongoIdParamValidator, hrController.approveLeave);
router.put('/leaves/:id/reject', rejectLeaveValidator, hrController.rejectLeave);

// Reports
router.get('/reports/attendance', hrController.getAttendanceReports);
router.get('/reports/leaves', hrController.getLeaveReports);

// Payroll Endpoints
router.get('/payroll/summary', payrollController.getSummary);
router.get('/payroll/employees', payrollController.getEmployeesPayroll);
router.get('/payroll/conflicts', payrollController.getConflicts);
router.post('/payroll/conflicts/archive-resolved', payrollController.archiveResolvedConflicts);
router.post('/payroll/conflicts/:conflictId/resolve', payrollController.resolveConflict);
router.get('/payroll/employees/:employeeId', payrollController.getEmployeePayrollById);

// Employee-wise salary payment tracking (separate from legacy batch payment status)
router.get('/payroll/payments', payrollController.getSalaryPayments);
router.get('/payroll/payments/summary', payrollController.getSalaryPaymentSummary);
router.get('/payroll/payments/history', payrollController.getSalaryPaymentHistory);
router.post('/payroll/payments/:paymentId/mark-paid', payrollController.markSalaryPaymentPaid);
router.get('/payroll/payments/:paymentId', payrollController.getSalaryPayment);

// Payroll Batches, Finalization & Payslip Endpoints
router.post('/payroll/batches', payrollController.createDraftBatch);
router.post('/payroll/batches/draft', payrollController.createDraftBatch);
router.get('/payroll/batches', payrollController.getBatches);
router.post('/payroll/batches/finalize', payrollController.finalizeBatch);
router.post('/payroll/batches/:batchId/finalize', payrollController.finalizeBatch);
router.post('/payroll/batches/:batchId/pay', payrollController.markBatchAsPaid);
router.get('/payroll/batches/:batchId', payrollController.getBatchById);
router.get('/payroll/batches/:batchId/employees/:employeeId/payslip', payrollController.getEmployeePayslip);

// Task Management Endpoints
router.get('/tasks', taskController.getTasks);
router.post('/tasks', taskController.createTask);
router.get('/tasks/:id', taskController.getTaskById);
router.put('/tasks/:id', taskController.updateTask);
router.delete('/tasks/:id', taskController.deleteTask);

// Department Chat & Messaging Endpoints (Supports both :deptKey and :departmentKey)
router.get('/company-chat', chatController.getCompanyConversation);
router.get('/company-chat/messages', chatController.getCompanyMessages);
router.post('/company-chat/messages', chatController.sendCompanyMessage);
router.delete('/company-chat/messages/:messageId', chatController.deleteMessageForEveryone);
router.patch('/company-chat/messages/:messageId/delete-for-me', chatController.deleteMessageForMe);
router.get('/departments/:deptKey/messages', chatController.getDepartmentMessages);
router.get('/departments/:deptKey/messages/search', chatController.searchDepartmentMessages);
router.post('/departments/:deptKey/messages/clear', chatController.clearDepartmentChat);
router.post('/departments/:deptKey/messages', chatController.sendDepartmentMessage);
router.get('/departments/:departmentKey/messages', chatController.getDepartmentMessages);
router.get('/departments/:departmentKey/messages/search', chatController.searchDepartmentMessages);
router.post('/departments/:departmentKey/messages/clear', chatController.clearDepartmentChat);
router.post('/departments/:departmentKey/messages', chatController.sendDepartmentMessage);
router.delete('/departments/:deptKey/messages/:messageId', chatController.deleteMessageForEveryone);
router.patch('/departments/:deptKey/messages/:messageId/delete-for-me', chatController.deleteMessageForMe);
router.delete('/departments/:departmentKey/messages/:messageId', chatController.deleteMessageForEveryone);
router.patch('/departments/:departmentKey/messages/:messageId/delete-for-me', chatController.deleteMessageForMe);

// Staff Daily Work Updates (Authorized HR/Super Admin retrieval & bulk permanent deletion)
router.get('/daily-updates', hrDailyUpdatesQueryValidator, dailyUpdateController.getHRDailyUpdates);
router.delete('/daily-updates/all', dailyUpdateController.clearAllDailyUpdates);
router.post('/daily-updates/clear-all', dailyUpdateController.clearAllDailyUpdates);
router.delete('/daily-updates', dailyUpdateController.bulkDeleteDailyUpdates);
router.post('/daily-updates/bulk-delete', dailyUpdateController.bulkDeleteDailyUpdates);
router.get('/daily-updates/:id', mongoIdParamValidator, dailyUpdateController.getHRDailyUpdateById);
router.get('/daily-updates/:id/comments', mongoIdParamValidator, dailyUpdateController.hrGetComments);
router.post('/daily-updates/:id/comments', mongoIdParamValidator, dailyUpdateController.hrComment);
router.put('/daily-updates/:id/comments/:commentId', mongoIdParamValidator, dailyUpdateController.hrEditComment);
router.delete('/daily-updates/:id/comments/:commentId', mongoIdParamValidator, dailyUpdateController.hrDeleteComment);
router.patch('/daily-updates/:id/review', mongoIdParamValidator, dailyUpdateController.hrSetReviewStatus);
router.get('/employees/:id/daily-updates', dailyUpdateController.getEmployeeDailyUpdates);

module.exports = router;
