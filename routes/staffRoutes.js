const express = require('express');
const router = express.Router();
const staffController = require('../controllers/staffController');
const documentController = require('../controllers/documentController');
const taskController = require('../controllers/taskController');
const chatController = require('../controllers/chatController');
const dailyUpdateController = require('../controllers/dailyUpdateController');
const payrollController = require('../controllers/payrollController');
const attendanceRequestController = require('../controllers/attendanceRequestController');
const authMiddleware = require('../middleware/authMiddleware');
const roleMiddleware = require('../middleware/roleMiddleware');
const { leaveAttachmentUpload } = require('../middleware/documentUploadMiddleware');
const {
  updateProfileValidator,
  checkInValidator,
  checkOutValidator,
  breakStartValidator,
  breakEndValidator,
  applyLeaveValidator,
  leaveIdParamValidator,
  dailyUpdateValidator,
  dailyUpdateIdParamValidator,
  attendanceIdParamValidator
} = require('../validators/staffValidator');

// Protect all Staff routes with JWT authentication
router.use(authMiddleware);

// Middleware for routes strictly reserved for STAFF role
const staffOnly = roleMiddleware('STAFF');

// Middleware for self-service attendance, shift & leave actions (accessible to STAFF, HR, and SUPER_ADMIN)
const selfServiceAuth = roleMiddleware('STAFF', 'HR', 'SUPER_ADMIN');

// Middleware for department chat routes (accessible to STAFF, HR, and SUPER_ADMIN)
const departmentChatAuth = roleMiddleware('STAFF', 'HR', 'SUPER_ADMIN');

// Dashboard
router.get('/dashboard', staffOnly, staffController.getDashboard);

// Company-Wide Birthdays for Staff View (Tech & Telecalling)
const { birthdaysValidator } = require('../validators/hrValidator');
router.get('/birthdays', staffOnly, birthdaysValidator, staffController.getBirthdays);

// Profile
router.get('/profile', staffOnly, staffController.getProfile);
router.put('/profile', staffOnly, updateProfileValidator, staffController.updateProfile);

// Documents (Staff can only view/download their own documents)
router.get('/documents', staffOnly, documentController.getMyDocuments);
router.get('/documents/:docId', staffOnly, documentController.getStaffDocumentById);
router.get('/documents/:docId/download', staffOnly, documentController.downloadDocument);

// Attendance
router.get('/attendance/today', selfServiceAuth, staffController.getShiftStatus);
router.get('/attendance/shift-status', selfServiceAuth, staffController.getShiftStatus);
router.post('/attendance/check-in', selfServiceAuth, checkInValidator, staffController.checkIn);
router.post('/attendance/check-out', selfServiceAuth, checkOutValidator, staffController.checkOut);
router.post('/attendance/break-start', selfServiceAuth, breakStartValidator, staffController.startBreak);
router.post('/attendance/break-end', selfServiceAuth, breakEndValidator, staffController.endBreak);
router.post('/attendance/break/start', selfServiceAuth, breakStartValidator, staffController.startBreak);
router.post('/attendance/break/end', selfServiceAuth, breakEndValidator, staffController.endBreak);
router.post('/attendance/breaks/start', selfServiceAuth, breakStartValidator, staffController.startBreak);
router.post('/attendance/breaks/end', selfServiceAuth, breakEndValidator, staffController.endBreak);
router.post('/attendance/:attendanceId/breaks/start', selfServiceAuth, breakStartValidator, staffController.startBreak);
router.post('/attendance/:attendanceId/breaks/end', selfServiceAuth, breakEndValidator, staffController.endBreak);
router.get('/attendance', selfServiceAuth, staffController.getAttendance);
router.post('/attendance/requests', selfServiceAuth, attendanceRequestController.createRequest);
router.get('/attendance/requests', selfServiceAuth, attendanceRequestController.getStaffRequests);
// Clear attendance history from staff's own view (non-destructive cutoff)
router.delete('/attendance/history', staffOnly, staffController.clearAttendanceHistory);
router.post('/attendance/clear-history', staffOnly, staffController.clearAttendanceHistory);
router.post('/attendance/history/clear', staffOnly, staffController.clearAttendanceHistory);
// Detail view for a single attendance record (own only)
router.get('/attendance/:attendanceId', selfServiceAuth, attendanceIdParamValidator, staffController.getAttendanceById);

// Leaves
router.get('/leaves/balance', selfServiceAuth, staffController.getLeaveBalance);
router.get('/leave-balance', selfServiceAuth, staffController.getLeaveBalance);
router.post('/leaves', selfServiceAuth, leaveAttachmentUpload, applyLeaveValidator, staffController.applyLeave);
router.get('/leaves', selfServiceAuth, staffController.getLeaves);
router.get('/leaves/:id', selfServiceAuth, leaveIdParamValidator, staffController.getLeaveById);
router.delete('/leaves/:id', selfServiceAuth, leaveIdParamValidator, staffController.cancelLeave);

// Tasks (Staff view and manage own tasks)
router.get('/tasks', staffOnly, taskController.getStaffTasks);
router.get('/tasks/:id', staffOnly, taskController.getTaskById);
router.patch('/tasks/:id/status', staffOnly, taskController.updateStaffTaskStatus);

// Daily Work Updates (Staff submits and views own daily updates)
router.post('/daily-updates', staffOnly, dailyUpdateValidator, dailyUpdateController.submitDailyUpdate);
router.get('/daily-updates', staffOnly, dailyUpdateController.getStaffDailyUpdates);
// Static path first so 'feedback' is not taken as an :id
router.get('/daily-updates/feedback/summary', staffOnly, dailyUpdateController.staffFeedbackSummary);
router.get('/daily-updates/feedback/unread-count', staffOnly, dailyUpdateController.staffUnreadFeedbackCount);
router.get('/daily-updates/:id', staffOnly, dailyUpdateIdParamValidator, dailyUpdateController.getStaffDailyUpdateById);
router.put('/daily-updates/:id', staffOnly, dailyUpdateIdParamValidator, dailyUpdateValidator, dailyUpdateController.updateStaffDailyUpdate);
router.get('/daily-updates/:id/comments', staffOnly, dailyUpdateIdParamValidator, dailyUpdateController.staffGetComments);
router.post('/daily-updates/:id/comments', staffOnly, dailyUpdateIdParamValidator, dailyUpdateController.staffReply);
router.put('/daily-updates/:id/comments/:commentId', staffOnly, dailyUpdateIdParamValidator, dailyUpdateController.staffEditReply);
router.delete('/daily-updates/:id/comments/:commentId', staffOnly, dailyUpdateIdParamValidator, dailyUpdateController.staffDeleteReply);
router.post('/daily-updates/:id/feedback/seen', staffOnly, dailyUpdateIdParamValidator, dailyUpdateController.staffMarkFeedbackSeen);

// Department Chat & Messaging
router.get('/company-chat', departmentChatAuth, chatController.getCompanyConversation);
router.get('/company-chat/messages', departmentChatAuth, chatController.getCompanyMessages);
router.post('/company-chat/messages', departmentChatAuth, chatController.sendCompanyMessage);
router.delete('/company-chat/messages/:messageId', departmentChatAuth, chatController.deleteMessageForEveryone);
router.patch('/company-chat/messages/:messageId/delete-for-me', departmentChatAuth, chatController.deleteMessageForMe);
// Primary StaffHub conversation endpoints
router.get('/chat/messages', staffOnly, chatController.getStaffMessages);
router.get('/chat/messages/search', staffOnly, chatController.searchStaffDepartmentMessages);
router.post('/chat/messages', staffOnly, chatController.sendStaffMessage);
router.post('/chat/clear', staffOnly, chatController.clearStaffDepartmentChat);
router.delete('/chat/messages/:messageId', staffOnly, chatController.deleteMessageForEveryone);
router.patch('/chat/messages/:messageId/delete-for-me', staffOnly, chatController.deleteMessageForMe);

// Department-specific routes (accessible to STAFF, HR, and SUPER_ADMIN)
router.get('/departments/:deptKey/messages', departmentChatAuth, chatController.getDepartmentMessages);
router.get('/departments/:deptKey/messages/unread-count', staffOnly, chatController.getStaffUnreadMessageCount);
router.post('/departments/:deptKey/messages/read', staffOnly, chatController.markStaffMessagesRead);
router.get('/departments/:deptKey/messages/search', departmentChatAuth, chatController.searchDepartmentMessages);
router.post('/departments/:deptKey/messages/clear', departmentChatAuth, chatController.clearDepartmentChat);
router.post('/departments/:deptKey/messages', departmentChatAuth, chatController.sendDepartmentMessage);
router.get('/departments/:departmentKey/messages', departmentChatAuth, chatController.getDepartmentMessages);
router.get('/departments/:departmentKey/messages/unread-count', staffOnly, chatController.getStaffUnreadMessageCount);
router.post('/departments/:departmentKey/messages/read', staffOnly, chatController.markStaffMessagesRead);
router.get('/departments/:departmentKey/messages/search', departmentChatAuth, chatController.searchDepartmentMessages);
router.post('/departments/:departmentKey/messages/clear', departmentChatAuth, chatController.clearDepartmentChat);
router.post('/departments/:departmentKey/messages', departmentChatAuth, chatController.sendDepartmentMessage);
router.delete('/departments/:deptKey/messages/:messageId', departmentChatAuth, chatController.deleteMessageForEveryone);
router.patch('/departments/:deptKey/messages/:messageId/delete-for-me', departmentChatAuth, chatController.deleteMessageForMe);
router.delete('/departments/:departmentKey/messages/:messageId', departmentChatAuth, chatController.deleteMessageForEveryone);
router.patch('/departments/:departmentKey/messages/:messageId/delete-for-me', departmentChatAuth, chatController.deleteMessageForMe);

// Staff Payslip Endpoints (Strictly scoped to authenticated staff user and finalized/paid batches)
router.get('/payslips', staffOnly, payrollController.getStaffPayslips);
router.get('/payslips/:batchId', staffOnly, payrollController.getStaffPayslipByBatchId);

module.exports = router;
