process.env.NODE_ENV = 'test';
process.env.JWT_SECRET = 'break-overtime-test-secret-at-least-32-chars-long!';
process.env.JWT_REFRESH_SECRET = 'break-overtime-refresh-secret-at-least-32-chars!!';

const http = require('http');
const assert = require('assert');
const mongoose = require('mongoose');
const { io: ioClient } = require('socket.io-client');
const { connectTestDatabase } = require('./testDatabase');
const { app, socketService } = require('../server');
const User = require('../models/User');
const Employee = require('../models/Employee');
const Attendance = require('../models/Attendance');
const DepartmentSchedule = require('../models/DepartmentSchedule');
const HRNotification = require('../models/HRNotification');
const hrNotificationService = require('../services/hrNotificationService');

async function request(server, method, path, token = null, body = null) {
  const port = server.address().port;
  const res = await fetch(`http://127.0.0.1:${port}${path}`, {
    method,
    headers: {
      'Content-Type': 'application/json',
      ...(token ? { Authorization: `Bearer ${token}` } : {})
    },
    body: body ? JSON.stringify(body) : undefined
  });
  let json;
  try {
    json = await res.json();
  } catch {
    json = {};
  }
  return { status: res.status, body: json };
}

function connectSocket(port, token) {
  const socket = ioClient(`http://127.0.0.1:${port}`, {
    auth: { token },
    transports: ['websocket'],
    reconnection: false,
    timeout: 5000
  });
  return new Promise((resolve, reject) => {
    socket.once('connect', () => resolve(socket));
    socket.once('connect_error', reject);
  });
}

async function main() {
  console.log('\n================================================================');
  console.log('   BREAK OVERTIME HR NOTIFICATION & OPTION A TIMER VERIFICATION ');
  console.log('================================================================\n');

  await connectTestDatabase();
  await HRNotification.deleteMany({});

  const server = http.createServer(app);
  socketService.initSocket(server, { origin: '*' });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  const sockets = [];

  try {
    await DepartmentSchedule.create({
      department: 'TECH',
      checkInTime: '09:00',
      checkOutTime: '18:00',
      gracePeriodMinutes: 15,
      timezone: 'Asia/Kolkata',
      workingDays: [1, 2, 3, 4, 5, 6]
    });

    await User.create({
      firstName: 'HR',
      lastName: 'Manager',
      email: 'hr.break.alert@company.com',
      password: 'Password123!',
      role: 'HR',
      isActive: true
    });
    const hrLogin = await request(server, 'POST', '/api/auth/login', null, {
      email: 'hr.break.alert@company.com',
      password: 'Password123!'
    });
    assert.strictEqual(hrLogin.status, 200);
    const hrToken = hrLogin.body.data.accessToken;

    const staffUser = await User.create({
      firstName: 'Ravi',
      lastName: 'Verma',
      email: 'ravi.break@company.com',
      password: 'Password123!',
      role: 'STAFF',
      isActive: true
    });
    const staffEmp = await Employee.create({
      user: staffUser._id,
      employeeId: 'TECH201',
      firstName: 'Ravi',
      lastName: 'Verma',
      email: 'ravi.break@company.com',
      department: 'Tech',
      designation: 'Developer',
      joiningDate: new Date('2025-01-01'),
      status: 'ACTIVE'
    });
    const staffLogin = await request(server, 'POST', '/api/auth/login', null, {
      email: 'ravi.break@company.com',
      password: 'Password123!'
    });
    assert.strictEqual(staffLogin.status, 200);
    const staffToken = staffLogin.body.data.accessToken;

    const hrSocket = await connectSocket(port, hrToken);
    sockets.push(hrSocket);
    const receivedSocketAlerts = [];
    hrSocket.on('break_overtime', (payload) => receivedSocketAlerts.push(payload));

    // 1. Check in and backdate checkIn by 3 hours
    const checkInRes = await request(server, 'POST', '/api/staff/attendance/check-in', staffToken, {
      workMode: 'In-Office'
    });
    assert.ok([200, 201].includes(checkInRes.status), `Expected 200/201 from check-in, got ${checkInRes.status}`);
    const attDoc = await Attendance.findOne({ employee: staffEmp._id }).sort({ createdAt: -1 });
    const threeHoursAgo = new Date(Date.now() - 180 * 60 * 1000);
    attDoc.checkIn = threeHoursAgo;
    await attDoc.save();

    // 2. Start Tea Break 1 -> backdate startTime to 18m ago (> 15m allowance)
    const tea1Start = await request(server, 'POST', '/api/staff/attendance/break-start', staffToken, {
      breakType: 'tea_break_1'
    });
    assert.strictEqual(tea1Start.status, 200);
    const tea1StartTime = new Date(Date.now() - 18 * 60 * 1000);
    await Attendance.updateOne(
      { _id: attDoc._id },
      {
        $set: {
          'activeBreak.startTime': tea1StartTime,
          breakStartedAt: tea1StartTime,
          'breaks.0.startTime': tea1StartTime
        }
      }
    );

    // 3. Periodic sweep detects active Tea Break 1 overtime (>15m) & emits once to HR
    const sweep1 = await hrNotificationService.sweepActiveOverdueBreaks();
    assert.strictEqual(sweep1.newlyNotified, 1, 'Sweep notifies HR for active tea break > 15m');
    await new Promise((r) => setTimeout(r, 150));
    assert.strictEqual(receivedSocketAlerts.length, 1, 'HR socket received 1 break_overtime alert');
    assert.strictEqual(receivedSocketAlerts[0].breakLabel, 'Tea Break 1');
    assert.strictEqual(receivedSocketAlerts[0].allowedMinutes, 15);
    assert.strictEqual(receivedSocketAlerts[0].overtimeMinutes, 3);

    // Repeating sweep + status check + endBreak must NEVER emit a duplicate HR alert
    const sweep2 = await hrNotificationService.sweepActiveOverdueBreaks();
    assert.strictEqual(sweep2.newlyNotified, 0, 'Repeated sweep deduplicates existing active alert');
    const shiftStatusRes = await request(server, 'GET', '/api/staff/attendance/today', staffToken);
    assert.strictEqual(shiftStatusRes.status, 200);
    // Option A: active shift duration stays paused at net active duration (~162m = 180m - 18m active break), never subtracting overtime twice
    assert.ok(
      shiftStatusRes.body.data.durationMinutes >= 161 && shiftStatusRes.body.data.durationMinutes <= 163,
      `Option A frozen shift duration stays ~162m while on 18m break (got ${shiftStatusRes.body.data.durationMinutes})`
    );
    const tea1End = await request(server, 'POST', '/api/staff/attendance/break-end', staffToken, {
      breakType: 'tea_break_1'
    });
    assert.strictEqual(tea1End.status, 200);
    await new Promise((r) => setTimeout(r, 150));
    assert.strictEqual(receivedSocketAlerts.length, 1, 'endBreak does not emit duplicate socket alert for already-notified tea break');
    const teaAlertsCount = await HRNotification.countDocuments({ type: 'BREAK_OVERTIME' });
    assert.strictEqual(teaAlertsCount, 1, 'Exactly 1 persisted HRNotification for Tea Break 1 overtime');
    console.log('  [PASS] Active tea break >15m triggers single deduplicated HR notification & Option A stays paused');

    // 4. Start Lunch Break (30m allowance): at 25m elapsed -> NO alert!
    const lunchStart = await request(server, 'POST', '/api/staff/attendance/break-start', staffToken, {
      breakType: 'lunch'
    });
    assert.strictEqual(lunchStart.status, 200);
    const twentyFiveMinsAgo = new Date(Date.now() - 25 * 60 * 1000);
    await Attendance.updateOne(
      { _id: attDoc._id },
      {
        $set: {
          'activeBreak.startTime': twentyFiveMinsAgo,
          breakStartedAt: twentyFiveMinsAgo,
          'breaks.1.startTime': twentyFiveMinsAgo
        }
      }
    );
    const sweepLunchOk = await hrNotificationService.sweepActiveOverdueBreaks();
    assert.strictEqual(sweepLunchOk.newlyNotified, 0, '25m lunch break does NOT trigger alert (30m allowance)');
    assert.strictEqual(await HRNotification.countDocuments({ type: 'BREAK_OVERTIME' }), 1);

    // Advance lunch start to 36m ago -> endBreak triggers Lunch Break overtime alert (30m allowed, 36m taken, 6m overtime)
    const thirtySixMinsAgo = new Date(Date.now() - 36 * 60 * 1000);
    await Attendance.updateOne(
      { _id: attDoc._id },
      {
        $set: {
          'activeBreak.startTime': thirtySixMinsAgo,
          breakStartedAt: thirtySixMinsAgo,
          'breaks.1.startTime': thirtySixMinsAgo
        }
      }
    );
    const lunchEnd = await request(server, 'POST', '/api/staff/attendance/break-end', staffToken, {
      breakType: 'lunch'
    });
    assert.strictEqual(lunchEnd.status, 200);
    assert.strictEqual(lunchEnd.body.data.allowedMinutes, 30);
    assert.strictEqual(lunchEnd.body.data.overtimeMinutes, 6);
    await new Promise((r) => setTimeout(r, 150));
    assert.strictEqual(receivedSocketAlerts.length, 2, 'HR socket received Lunch Break overtime alert on endBreak');
    assert.strictEqual(receivedSocketAlerts[1].breakLabel, 'Lunch Break');
    assert.strictEqual(receivedSocketAlerts[1].allowedMinutes, 30);
    assert.strictEqual(receivedSocketAlerts[1].actualMinutes, 36);
    assert.strictEqual(receivedSocketAlerts[1].overtimeMinutes, 6);
    console.log('  [PASS] Lunch break enforces 30m allowance (no alert at 25m; alert on 36m endBreak)');

    // 5. GET /api/hr/notifications + mark read + read-all endpoints work cleanly
    const notifListRes = await request(server, 'GET', '/api/hr/notifications', hrToken);
    assert.strictEqual(notifListRes.status, 200);
    assert.strictEqual(notifListRes.body.data.notifications.length, 2, 'GET /api/hr/notifications returns 2 persisted overtime alerts');
    assert.strictEqual(notifListRes.body.data.notifications[0].isRead, false);

    const firstId = notifListRes.body.data.notifications[0].id;
    const markOneRes = await request(server, 'PATCH', `/api/hr/notifications/${firstId}/read`, hrToken);
    assert.strictEqual(markOneRes.status, 200);
    assert.strictEqual(markOneRes.body.data.isRead, true);

    const markAllRes = await request(server, 'PATCH', '/api/hr/notifications/read-all', hrToken);
    assert.strictEqual(markAllRes.status, 200);
    const afterReadRes = await request(server, 'GET', '/api/hr/notifications', hrToken);
    assert.ok(afterReadRes.body.data.notifications.every(n => n.isRead === true), 'All notifications marked as read');
    console.log('  [PASS] GET /api/hr/notifications and read-tracking endpoints work cleanly');

    console.log('\n================================================================');
    console.log('   ALL BREAK OVERTIME NOTIFICATION TESTS PASSED (100%)          ');
    console.log('================================================================\n');
  } finally {
    for (const s of sockets) s.disconnect();
    await new Promise((resolve) => server.close(resolve));
    await mongoose.disconnect();
  }
}

main().catch((err) => {
  console.error('Verification failed:', err);
  process.exit(1);
});
