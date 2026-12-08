process.env.NODE_ENV = 'test';
process.env.JWT_SECRET = 'deletion-session-invalidation-test-secret-32chars!';
process.env.JWT_REFRESH_SECRET = 'deletion-session-invalidation-refresh-32chars!!';

const assert = require('assert/strict');
const http = require('http');
const mongoose = require('mongoose');
const { io: ioClient } = require('socket.io-client');
const { app, server } = require('../server');
const { connectTestDatabase } = require('./testDatabase');
const User = require('../models/User');
const Employee = require('../models/Employee');
const Attendance = require('../models/Attendance');
const Leave = require('../models/Leave');
const DailyUpdate = require('../models/DailyUpdate');
const DailyUpdateComment = require('../models/DailyUpdateComment');
const DepartmentChatMessage = require('../models/DepartmentChatMessage');

function request(port, method, path, token = null, body = null) {
  return new Promise((resolve, reject) => {
    const payload = body ? Buffer.from(JSON.stringify(body)) : null;
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port,
        method,
        path,
        headers: {
          ...(payload ? { 'Content-Type': 'application/json', 'Content-Length': payload.length } : {}),
          ...(token ? { Authorization: `Bearer ${token}` } : {})
        }
      },
      (res) => {
        let raw = '';
        res.on('data', (chunk) => { raw += chunk; });
        res.on('end', () => {
          let parsed = null;
          try {
            parsed = raw ? JSON.parse(raw) : {};
          } catch {
            parsed = { raw };
          }
          resolve({ status: res.statusCode, body: parsed });
        });
      }
    );
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

function connectSocket(port, token) {
  return new Promise((resolve, reject) => {
    const socket = ioClient(`http://127.0.0.1:${port}`, {
      auth: { token },
      transports: ['websocket'],
      reconnection: false
    });
    const timeout = setTimeout(() => {
      socket.close();
      reject(new Error('Socket connection timed out'));
    }, 5000);
    socket.on('connect', () => {
      clearTimeout(timeout);
      resolve(socket);
    });
    socket.on('connect_error', (err) => {
      clearTimeout(timeout);
      reject(err);
    });
  });
}

async function run() {
  console.log('========================================================================');
  console.log('   STAFF ACCOUNT DELETION & IMMEDIATE SESSION INVALIDATION TEST SUITE   ');
  console.log('========================================================================\n');

  await connectTestDatabase();

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  console.log(`Test HTTP + Socket.IO server listening on port ${port}\n`);

  const socketsToCleanup = [];
  try {
    // 1. Seed Super Admin & HR Manager
    await User.create({
      firstName: 'Super',
      lastName: 'Admin',
      email: 'superadmin@lysoft.com',
      password: 'SuperPassword123!',
      role: 'SUPER_ADMIN',
      isActive: true
    });
    const hrUser = await User.create({
      firstName: 'HR',
      lastName: 'Admin',
      email: 'hradmin@lysoft.com',
      password: 'HrPassword123!',
      role: 'HR',
      isActive: true
    });

    const saLogin = await request(port, 'POST', '/api/auth/login', null, {
      email: 'superadmin@lysoft.com',
      password: 'SuperPassword123!'
    });
    assert.strictEqual(saLogin.status, 200, 'SUPER_ADMIN login succeeds');

    const hrLogin = await request(port, 'POST', '/api/auth/login', null, {
      email: 'hradmin@lysoft.com',
      password: 'HrPassword123!'
    });
    assert.strictEqual(hrLogin.status, 200, 'HR login succeeds');
    const hrToken = hrLogin.body.data.accessToken;

    // 2. Create 3 staff members:
    // - targetEmp: active Socket.IO + REST session -> will be deleted
    // - offlineEmp: disconnected from Socket.IO -> will be deleted
    // - bystanderEmp: active Socket.IO + REST session -> must stay active!
    const createTarget = await request(port, 'POST', '/api/hr/employees', hrToken, {
      employeeId: 'EMP-DEL-001',
      firstName: 'Target',
      lastName: 'Staff',
      email: 'target.staff@lysoft.com',
      password: 'StaffPassword123!',
      department: 'Tech',
      designation: 'Developer'
    });
    assert.strictEqual(createTarget.status, 201);
    const targetEmpId = createTarget.body.data._id || createTarget.body.data.id;

    const createOffline = await request(port, 'POST', '/api/hr/employees', hrToken, {
      employeeId: 'EMP-DEL-002',
      firstName: 'Offline',
      lastName: 'Staff',
      email: 'offline.staff@lysoft.com',
      password: 'StaffPassword123!',
      department: 'Tech',
      designation: 'QA'
    });
    assert.strictEqual(createOffline.status, 201);
    const offlineEmpId = createOffline.body.data._id || createOffline.body.data.id;

    const createBystander = await request(port, 'POST', '/api/hr/employees', hrToken, {
      employeeId: 'EMP-ACT-003',
      firstName: 'Active',
      lastName: 'Colleague',
      email: 'active.colleague@lysoft.com',
      password: 'StaffPassword123!',
      department: 'Tech',
      designation: 'Engineer'
    });
    assert.strictEqual(createBystander.status, 201);
    const bystanderEmpId = createBystander.body.data._id || createBystander.body.data.id;

    // 3. Log in all 3 active employees
    const targetLogin = await request(port, 'POST', '/api/auth/login', null, {
      email: 'target.staff@lysoft.com',
      password: 'StaffPassword123!'
    });
    assert.strictEqual(targetLogin.status, 200, 'Active employee can log in');
    const targetToken = targetLogin.body.data.accessToken;
    const targetRefresh = targetLogin.body.data.refreshToken;

    const offlineLogin = await request(port, 'POST', '/api/auth/login', null, {
      email: 'offline.staff@lysoft.com',
      password: 'StaffPassword123!'
    });
    assert.strictEqual(offlineLogin.status, 200);
    const offlineToken = offlineLogin.body.data.accessToken;

    const bystanderLogin = await request(port, 'POST', '/api/auth/login', null, {
      email: 'active.colleague@lysoft.com',
      password: 'StaffPassword123!'
    });
    assert.strictEqual(bystanderLogin.status, 200);
    const bystanderToken = bystanderLogin.body.data.accessToken;

    // 4. Create historical records for target staff via real staff APIs (attendance, leave, daily update + feedback comment, chat)
    const checkInRes = await request(port, 'POST', '/api/staff/attendance/check-in', targetToken, {
      workMode: 'In-Office',
      remarks: 'Morning shift'
    });
    assert.strictEqual(checkInRes.status, 201, 'Target staff checked in');

    const leaveRes = await request(port, 'POST', '/api/staff/leaves', targetToken, {
      leaveType: 'CASUAL',
      startDate: '2026-12-20',
      endDate: '2026-12-20',
      reason: 'Personal errand'
    });
    assert.strictEqual(leaveRes.status, 201, 'Target staff submitted leave');

    const updateRes = await request(port, 'POST', '/api/staff/daily-updates', targetToken, {
      title: 'Work Log',
      updateText: 'Completed API integration'
    });
    assert.strictEqual(updateRes.status, 201, 'Target staff posted daily update');
    const updateId = updateRes.body.data._id || updateRes.body.data.id;

    const feedbackRes = await request(port, 'POST', `/api/hr/daily-updates/${updateId}/comments`, hrToken, {
      text: 'Good work on the integration!'
    });
    assert.strictEqual(feedbackRes.status, 201, 'HR posted feedback comment on daily update');

    const chatRes = await request(port, 'POST', '/api/staff/chat/messages', targetToken, {
      text: 'Hello Tech team!'
    });
    assert.strictEqual(chatRes.status, 201, 'Target staff sent department chat message');

    // 5. Connect active Socket.IO sessions for target & bystander, and connect+disconnect for offline staff
    const targetSocket = await connectSocket(port, targetToken);
    socketsToCleanup.push(targetSocket);
    const bystanderSocket = await connectSocket(port, bystanderToken);
    socketsToCleanup.push(bystanderSocket);

    const offlineSocket = await connectSocket(port, offlineToken);
    offlineSocket.disconnect();
    await new Promise((r) => setTimeout(r, 80));

    let targetDeactivatedPayload = null;
    let targetDisconnected = false;
    let bystanderDeactivated = false;
    let bystanderDisconnected = false;

    const targetEventPromise = new Promise((resolve) => {
      targetSocket.on('account_deactivated', (payload) => {
        targetDeactivatedPayload = payload;
        resolve(payload);
      });
    });
    const targetDisconnectPromise = new Promise((resolve) => {
      targetSocket.on('disconnect', () => {
        targetDisconnected = true;
        resolve();
      });
    });
    bystanderSocket.on('account_deactivated', () => {
      bystanderDeactivated = true;
    });
    bystanderSocket.on('disconnect', () => {
      bystanderDisconnected = true;
    });

    // 6. HR deletes target staff member -> immediate Socket.IO notification & disconnect + DB soft-delete
    const delTargetRes = await request(port, 'DELETE', `/api/hr/employees/${targetEmpId}`, hrToken);
    assert.strictEqual(delTargetRes.status, 200, 'HR soft-deleted target employee');
    assert.strictEqual(delTargetRes.body.data.softDeleted, true);
    assert.strictEqual(delTargetRes.body.data.historicalRecordsPreserved, true);

    await Promise.race([
      Promise.all([targetEventPromise, targetDisconnectPromise]),
      new Promise((_, reject) => setTimeout(() => reject(new Error('Timed out waiting for socket account_deactivated & disconnect')), 3000))
    ]);

    assert.ok(targetDeactivatedPayload, 'Active Socket.IO session received account_deactivated event');
    assert.strictEqual(targetDeactivatedPayload.code, 'ACCOUNT_DEACTIVATED');
    assert.strictEqual(targetDeactivatedPayload.staffId, String(targetEmpId), 'Event targeted using staff ID');
    assert.strictEqual(targetDeactivatedPayload.employeeId, 'EMP-DEL-001');
    assert.strictEqual(targetDisconnected, true, 'Deleted staff Socket.IO connection forcibly disconnected');
    console.log('  [PASS] Active Socket.IO session received account_deactivated event by staffId and disconnected');

    // Wait briefly to confirm bystander was NOT affected
    await new Promise((r) => setTimeout(r, 120));
    assert.strictEqual(bystanderDeactivated, false, 'Other active employee did NOT receive account_deactivated');
    assert.strictEqual(bystanderDisconnected, false, 'Other active employee Socket.IO stayed connected');
    console.log('  [PASS] Other active employee Socket.IO session remained unaffected');

    // 7. Deleted staff cannot reconnect Socket.IO with old token
    let reconnectFailed = false;
    try {
      const s = await connectSocket(port, targetToken);
      s.close();
    } catch (_) {
      reconnectFailed = true;
    }
    assert.strictEqual(reconnectFailed, true, 'Deleted staff cannot reconnect Socket.IO with existing token');
    console.log('  [PASS] Deleted staff blocked from Socket.IO reconnection');

    // 8. Deleted staff already-issued JWT rejected on ALL protected staff endpoints
    const protectedEndpoints = [
      ['GET', '/api/staff/dashboard'],
      ['GET', '/api/staff/profile'],
      ['GET', '/api/staff/attendance'],
      ['POST', '/api/staff/attendance/check-out', { remarks: 'Attempt after deletion' }],
      ['GET', '/api/staff/leaves'],
      ['GET', '/api/staff/leaves/balance'],
      ['GET', '/api/staff/daily-updates'],
      ['GET', '/api/staff/daily-updates/feedback/summary'],
      ['GET', '/api/staff/chat/messages'],
      ['GET', '/api/staff/tasks'],
      ['GET', '/api/staff/payslips'],
      ['GET', '/api/staff/birthdays']
    ];
    for (const [method, path, body] of protectedEndpoints) {
      const r = await request(port, method, path, targetToken, body || null);
      assert.strictEqual(r.status, 403, `${method} ${path} rejected with 403 after deletion`);
      assert.strictEqual(r.body.code, 'ACCOUNT_DEACTIVATED', `${method} ${path} returns code ACCOUNT_DEACTIVATED`);
    }
    console.log('  [PASS] Already-issued access token rejected (403 ACCOUNT_DEACTIVATED) across all protected staff APIs');

    // 9. Deleted staff refresh token rejected & re-login with correct password rejected
    const refreshAfterDel = await request(port, 'POST', '/api/auth/refresh-token', null, {
      refreshToken: targetRefresh
    });
    assert.ok([401, 403].includes(refreshAfterDel.status), 'Refresh token rejected after deletion');

    const reloginRes = await request(port, 'POST', '/api/auth/login', null, {
      email: 'target.staff@lysoft.com',
      password: 'StaffPassword123!'
    });
    assert.strictEqual(reloginRes.status, 403, 'Deleted staff login blocked with 403 even with correct credentials');
    assert.strictEqual(reloginRes.body.code, 'ACCOUNT_DEACTIVATED');
    console.log('  [PASS] Deleted employee cannot refresh token or re-login with valid credentials');

    // 10. Disconnected staff session rejected on next API request after deletion
    const delOfflineRes = await request(port, 'DELETE', `/api/hr/employees/${offlineEmpId}`, hrToken);
    assert.strictEqual(delOfflineRes.status, 200);
    const offlineNextApi = await request(port, 'GET', '/api/staff/dashboard', offlineToken);
    assert.strictEqual(offlineNextApi.status, 403, 'Disconnected staff session rejected on next API request with 403');
    assert.strictEqual(offlineNextApi.body.code, 'ACCOUNT_DEACTIVATED');
    console.log('  [PASS] Disconnected staff session rejected on next REST request after deletion');

    // 11. Desync edge case: even if User.isActive were flipped to true in DB, authMiddleware checks Employee status and rejects + heals!
    await User.findOneAndUpdate({ email: 'target.staff@lysoft.com' }, { isActive: true });
    const desyncApi = await request(port, 'GET', '/api/staff/profile', targetToken);
    assert.strictEqual(desyncApi.status, 403, 'Auth middleware enforces Employee deleted/inactive state even on User.isActive desync');
    assert.strictEqual(desyncApi.body.code, 'ACCOUNT_DEACTIVATED');
    console.log('  [PASS] Auth middleware rejects deleted Employee even when User.isActive is desynced');

    // 12. Other active employee still works normally on REST APIs
    const bystanderDash = await request(port, 'GET', '/api/staff/dashboard', bystanderToken);
    assert.strictEqual(bystanderDash.status, 200, 'Other active employee remains logged in and accesses Staff Dashboard');
    const bystanderProfile = await request(port, 'GET', '/api/staff/profile', bystanderToken);
    assert.strictEqual(bystanderProfile.status, 200, 'Other active employee accesses profile normally');
    console.log('  [PASS] Other active employee continues working normally');

    // 13. Historical data remains completely preserved in MongoDB
    const [attCount, leaveCount, updateCount, commentCount, chatCount] = await Promise.all([
      Attendance.countDocuments({ employee: targetEmpId }),
      Leave.countDocuments({ employee: targetEmpId }),
      DailyUpdate.countDocuments({ employee: targetEmpId }),
      DailyUpdateComment.countDocuments({ dailyUpdate: updateId }),
      DepartmentChatMessage.countDocuments({ senderEmployee: targetEmpId })
    ]);
    assert.strictEqual(attCount, 1, 'Historical Attendance record preserved');
    assert.strictEqual(leaveCount, 1, 'Historical Leave record preserved');
    assert.strictEqual(updateCount, 1, 'Historical DailyUpdate record preserved');
    assert.strictEqual(commentCount, 1, 'Historical feedback comment preserved');
    assert.strictEqual(chatCount, 1, 'Historical chat message preserved');
    console.log('  [PASS] Historical attendance, leave, daily updates, feedback, and chat records preserved');

    // 14. HR staff list & detail reflect deleted/inactive status, and HR can manage other employees normally
    const defaultList = await request(port, 'GET', '/api/hr/employees', hrToken);
    assert.strictEqual(defaultList.status, 200);
    assert.ok(!defaultList.body.data.some((e) => e.employeeId === 'EMP-DEL-001'), 'Deleted staff excluded from active default HR list');
    assert.ok(defaultList.body.data.some((e) => e.employeeId === 'EMP-ACT-003'), 'Active colleague remains in HR list');

    const deletedList = await request(port, 'GET', '/api/hr/employees?includeDeleted=true', hrToken);
    assert.strictEqual(deletedList.status, 200);
    const deletedRow = deletedList.body.data.find((e) => e.employeeId === 'EMP-DEL-001');
    assert.ok(deletedRow, 'Deleted staff visible with includeDeleted=true');
    assert.strictEqual(deletedRow.isDeleted, true);
    assert.strictEqual(deletedRow.status, 'INACTIVE');
    assert.strictEqual(deletedRow.isDeactivated, true);

    const detailRes = await request(port, 'GET', `/api/hr/employees/${targetEmpId}`, hrToken);
    assert.strictEqual(detailRes.status, 200);
    assert.strictEqual(detailRes.body.data.isDeleted, true);
    assert.strictEqual(detailRes.body.data.status, 'INACTIVE');
    assert.strictEqual(detailRes.body.data.isDeactivated, true);

    const updateBystander = await request(port, 'PUT', `/api/hr/employees/${bystanderEmpId}`, hrToken, {
      designation: 'Senior Engineer'
    });
    assert.strictEqual(updateBystander.status, 200, 'HR can still manage other active employees normally');
    assert.strictEqual(updateBystander.body.data.designation, 'Senior Engineer');

    // HR and SUPER_ADMIN logins remain intact
    const hrRelogin = await request(port, 'POST', '/api/auth/login', null, {
      email: 'hradmin@lysoft.com',
      password: 'HrPassword123!'
    });
    assert.strictEqual(hrRelogin.status, 200, 'HR login unaffected');
    const saRelogin = await request(port, 'POST', '/api/auth/login', null, {
      email: 'superadmin@lysoft.com',
      password: 'SuperPassword123!'
    });
    assert.strictEqual(saRelogin.status, 200, 'SUPER_ADMIN login unaffected');
    console.log('  [PASS] HR staff list/detail reflect deleted status; HR & SUPER_ADMIN management unaffected');

    console.log('\n========================================================================');
    console.log('   ALL STAFF DELETION & SESSION INVALIDATION TESTS PASSED (100%)        ');
    console.log('========================================================================\n');
  } finally {
    for (const s of socketsToCleanup) {
      try { s.close(); } catch (_) {}
    }
    await new Promise((resolve) => server.close(resolve));
    await mongoose.disconnect();
  }
}

run().catch((err) => {
  console.error('\nVerification failed:', err);
  process.exit(1);
});
