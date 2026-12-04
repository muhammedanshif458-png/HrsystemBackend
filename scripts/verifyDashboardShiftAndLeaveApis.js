process.env.NODE_ENV = 'test';
process.env.JWT_SECRET = 'dashboard-shift-leave-test-secret-at-least-32-chars!!';
process.env.JWT_REFRESH_SECRET = 'dashboard-shift-leave-refresh-secret-at-least-32!!';

const assert = require('assert/strict');
const http = require('http');
const mongoose = require('mongoose');
const { app } = require('../server');
const { connectTestDatabase } = require('./testDatabase');
const User = require('../models/User');
const Employee = require('../models/Employee');
const Attendance = require('../models/Attendance');
const Leave = require('../models/Leave');
const PayrollConflict = require('../models/PayrollConflict');
const DepartmentSchedule = require('../models/DepartmentSchedule');
const { getDateKey } = require('../utils/attendanceSchedule');

function request(server, method, path, token = null, body = null) {
  return new Promise((resolve, reject) => {
    const payload = body ? Buffer.from(JSON.stringify(body)) : null;
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port: server.address().port,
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

async function main() {
  console.log('================================================================');
  console.log('   DASHBOARD SHIFT ACTIONS & LEAVE BALANCE API VERIFICATION     ');
  console.log('================================================================\n');

  await connectTestDatabase();
  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));

  try {
    // Seed Department Schedule
    await DepartmentSchedule.create({
      department: 'TECH',
      checkInTime: '10:00',
      checkOutTime: '18:00',
      gracePeriodMinutes: 15,
      timezone: 'Asia/Kolkata',
      workingDays: [1, 2, 3, 4, 5]
    });

    // 1. HR user WITHOUT pre-existing Employee record (verifies no 403/404 block on dashboard self-actions)
    await User.create({
      firstName: 'HR',
      lastName: 'Lead',
      email: 'hr.lead@company.com',
      password: 'Password123!',
      role: 'HR',
      isActive: true
    });
    const hrLogin = await request(server, 'POST', '/api/auth/login', null, {
      email: 'hr.lead@company.com',
      password: 'Password123!'
    });
    assert.strictEqual(hrLogin.status, 200, 'HR login succeeds');
    const hrToken = hrLogin.body.data.accessToken;

    // 2. Super Admin user WITHOUT pre-existing Employee record
    await User.create({
      firstName: 'Super',
      lastName: 'Admin',
      email: 'sa.lead@company.com',
      password: 'Password123!',
      role: 'SUPER_ADMIN',
      isActive: true
    });
    const saLogin = await request(server, 'POST', '/api/auth/login', null, {
      email: 'sa.lead@company.com',
      password: 'Password123!'
    });
    assert.strictEqual(saLogin.status, 200, 'Super Admin login succeeds');
    const saToken = saLogin.body.data.accessToken;

    // 3. Staff user WITH Employee profile
    const staffUser = await User.create({
      firstName: 'Tech',
      lastName: 'Staff',
      email: 'tech.staff@company.com',
      password: 'Password123!',
      role: 'STAFF',
      isActive: true
    });
    const staffEmp = await Employee.create({
      user: staffUser._id,
      employeeId: 'TECH001',
      firstName: 'Tech',
      lastName: 'Staff',
      email: 'tech.staff@company.com',
      department: 'Tech',
      designation: 'Engineer',
      workMode: 'Office',
      status: 'ACTIVE'
    });
    const staffLogin = await request(server, 'POST', '/api/auth/login', null, {
      email: 'tech.staff@company.com',
      password: 'Password123!'
    });
    assert.strictEqual(staffLogin.status, 200, 'Staff login succeeds');
    const staffToken = staffLogin.body.data.accessToken;

    // 4. Dashboard before HR check-in: includes shift summary with NOT_CHECKED_IN & keeps counts intact
    const dashBefore = await request(server, 'GET', '/api/hr/dashboard', hrToken);
    assert.strictEqual(dashBefore.status, 200, 'GET /api/hr/dashboard succeeds');
    assert.strictEqual(dashBefore.body.data.totalEmployees, 1, 'Dashboard does not auto-create HR employee on read');
    assert.strictEqual(dashBefore.body.data.shiftStatus, 'NOT_CHECKED_IN', 'Dashboard shiftStatus before check-in is NOT_CHECKED_IN');
    assert.strictEqual(typeof dashBefore.body.data.shiftWindow, 'string', 'Dashboard includes shiftWindow');
    assert.strictEqual(dashBefore.body.data.checkInTime, null, 'Dashboard checkInTime is null before check-in');
    assert.strictEqual(dashBefore.body.data.todayPresent, 0, 'Existing todayPresent count preserved');
    console.log('  [PASS] HR Dashboard stats include shift summary without altering aggregate counts');

    // 5. Role isolation check preserved for /api/staff/dashboard
    const hrOnStaffDash = await request(server, 'GET', '/api/staff/dashboard', hrToken);
    assert.strictEqual(hrOnStaffDash.status, 403, 'HR token on /api/staff/dashboard still returns 403');
    console.log('  [PASS] Existing /api/staff/dashboard role isolation preserved (403)');

    // 6. HR check-in from HR Dashboard with workMode: In-Office -> 201 (no 403/404)
    const hrCheckIn = await request(server, 'POST', '/api/hr/attendance/check-in', hrToken, {
      workMode: 'In-Office',
      remarks: 'Starting HR shift'
    });
    assert.strictEqual(hrCheckIn.status, 201, 'HR check-in via /api/hr/attendance/check-in succeeds (201)');
    assert.strictEqual(hrCheckIn.body.data.workMode, 'In-Office', 'Persisted workMode In-Office');
    assert.strictEqual(hrCheckIn.body.data.shiftStatus, 'CHECKED_IN', 'Returns shiftStatus CHECKED_IN');
    assert.ok(hrCheckIn.body.data.checkInTime, 'Returns checkInTime');
    assert.ok(hrCheckIn.body.data.shiftSummary, 'Returns shiftSummary');
    console.log('  [PASS] HR check-in succeeds with workMode In-Office and shiftSummary');

    // 6b. Duplicate same-day HR check-in MUST be rejected with 400 and keep original checkInTime intact
    const hrDuplicateCheckIn = await request(server, 'POST', '/api/hr/attendance/check-in', hrToken, {
      workMode: 'In-Office',
      remarks: 'Second session duplicate attempt'
    });
    assert.strictEqual(hrDuplicateCheckIn.status, 400, 'Duplicate HR check-in rejected with HTTP 400');
    assert.match(String(hrDuplicateCheckIn.body.message || ''), /already checked in/i);
    const hrStatusAfterDup = await request(server, 'GET', '/api/hr/attendance/shift-status', hrToken);
    assert.strictEqual(hrStatusAfterDup.status, 200);
    assert.strictEqual(
      hrStatusAfterDup.body.data.checkInTime,
      hrCheckIn.body.data.checkInTime,
      'Original checkInTime remains unchanged after duplicate attempt'
    );
    console.log('  [PASS] Duplicate same-day check-in blocked with 400 and preserves original checkInTime');

    // 7. Super Admin check-in via /api/staff/attendance/check-in with workMode: WFH -> 201 (no 403/404)
    const saCheckIn = await request(server, 'POST', '/api/staff/attendance/check-in', saToken, {
      workMode: 'WFH',
      remarks: 'Remote admin shift'
    });
    assert.strictEqual(saCheckIn.status, 201, 'Super Admin check-in via /api/staff/attendance/check-in succeeds (201)');
    assert.strictEqual(saCheckIn.body.data.workMode, 'WFH', 'Persisted workMode WFH');
    assert.strictEqual(saCheckIn.body.data.shiftStatus, 'CHECKED_IN');
    console.log('  [PASS] Super Admin self check-in via /api/staff/attendance/check-in succeeds with workMode WFH');

    // 8. Break start & break end for HR user (tea_break_1)
    const hrBreakStart = await request(server, 'POST', '/api/hr/attendance/break-start', hrToken, {
      breakType: 'tea_break_1'
    });
    assert.strictEqual(hrBreakStart.status, 200, 'HR break-start succeeds');
    assert.strictEqual(hrBreakStart.body.data.breakType, 'tea_break_1');
    assert.strictEqual(hrBreakStart.body.data.shiftStatus, 'ON_BREAK', 'shiftStatus transitions to ON_BREAK');

    const hrBreakEnd = await request(server, 'POST', '/api/hr/attendance/break-end', hrToken, {
      breakType: 'tea_break_1'
    });
    assert.strictEqual(hrBreakEnd.status, 200, 'HR break-end succeeds');
    assert.strictEqual(hrBreakEnd.body.data.activeBreak, null, 'activeBreak cleared after break-end');
    assert.strictEqual(hrBreakEnd.body.data.shiftStatus, 'CHECKED_IN', 'shiftStatus returns to CHECKED_IN');
    console.log('  [PASS] HR break-start (tea_break_1) and break-end update break state & shiftStatus');

    // 9. Dashboard while HR is checked in reflects HR user's shift summary & checked-out endpoint still works
    const dashAfterCheckIn = await request(server, 'GET', '/api/hr/dashboard', hrToken);
    assert.strictEqual(dashAfterCheckIn.status, 200);
    assert.strictEqual(dashAfterCheckIn.body.data.shiftStatus, 'CHECKED_IN');
    assert.strictEqual(dashAfterCheckIn.body.data.workMode, 'In-Office');
    assert.ok(dashAfterCheckIn.body.data.checkInTime);
    assert.strictEqual(dashAfterCheckIn.body.data.checkingCount, 2, 'checkingCount reflects HR + Super Admin checked in');
    assert.strictEqual(dashAfterCheckIn.body.data.todayWfh, 1, 'todayWfh reflects Super Admin WFH');

    // 10. HR check-out -> 200 & checked-out endpoint reflects 1
    const hrCheckOut = await request(server, 'POST', '/api/hr/attendance/check-out', hrToken, {
      remarks: 'EOD'
    });
    assert.strictEqual(hrCheckOut.status, 200, 'HR check-out succeeds');
    assert.strictEqual(hrCheckOut.body.data.shiftStatus, 'CHECKED_OUT');
    assert.ok(hrCheckOut.body.data.checkOutTime);

    const checkedOutRes = await request(server, 'GET', '/api/hr/attendance/checked-out', hrToken);
    assert.strictEqual(checkedOutRes.status, 200);
    assert.strictEqual(checkedOutRes.body.count, 1, '/api/hr/attendance/checked-out returns count 1');
    console.log('  [PASS] HR check-out updates shiftStatus=CHECKED_OUT and /api/hr/attendance/checked-out works');

    // 11. Staff check-in with In-Office & Leave Balance with APPROVED leaves + Conflict Resolution
    const staffCheckIn = await request(server, 'POST', '/api/staff/attendance/check-in', staffToken, {
      workMode: 'In-Office'
    });
    assert.strictEqual(staffCheckIn.status, 201);
    assert.strictEqual(staffCheckIn.body.data.shiftWindow, '10:00 - 18:00', 'Tech shiftWindow is 10:00 - 18:00');
    assert.strictEqual(staffCheckIn.body.data.workMode, 'In-Office');

    const year = Number(getDateKey(new Date(), 'Asia/Kolkata').slice(0, 4));
    // Create APPROVED Sick Leave (1 day) + APPROVED Casual Leave (2 days) + Conflict resolved as PRESENT on 1 Casual day
    const sickLeave = await Leave.create({
      employee: staffEmp._id,
      leaveType: 'SICK',
      durationType: 'FULL_DAY',
      totalDays: 1,
      duration: 1,
      startDate: new Date(`${year}-02-10T00:00:00.000Z`),
      endDate: new Date(`${year}-02-10T00:00:00.000Z`),
      reason: 'Fever',
      status: 'APPROVED'
    });
    const casualLeave = await Leave.create({
      employee: staffEmp._id,
      leaveType: 'CASUAL',
      durationType: 'FULL_DAY',
      totalDays: 2,
      duration: 2,
      startDate: new Date(`${year}-03-10T00:00:00.000Z`),
      endDate: new Date(`${year}-03-11T00:00:00.000Z`),
      reason: 'Personal',
      status: 'APPROVED'
    });
    // Half-day approved sick leave (0.5)
    await Leave.create({
      employee: staffEmp._id,
      leaveType: 'SICK',
      durationType: 'HALF_DAY',
      halfDaySession: 'FORENOON',
      totalDays: 0.5,
      duration: 0.5,
      startDate: new Date(`${year}-04-05T00:00:00.000Z`),
      endDate: new Date(`${year}-04-05T00:00:00.000Z`),
      reason: 'Clinic checkup',
      status: 'APPROVED'
    });
    // Conflict on 2026-03-10 resolved as PRESENT -> refunds 1 day of casualLeave (2 -> 1 used)
    const conflictAtt = await Attendance.create({
      employee: staffEmp._id,
      date: new Date(`${year}-03-10T00:00:00.000Z`),
      checkIn: new Date(`${year}-03-10T04:30:00.000Z`),
      status: 'PRESENT',
      workMode: 'Office'
    });
    await PayrollConflict.create({
      employee: staffEmp._id,
      employeeId: staffEmp.employeeId,
      dateKey: `${year}-03-10`,
      conflictDate: new Date(`${year}-03-10T00:00:00.000Z`),
      year,
      month: 3,
      attendance: conflictAtt._id,
      attendanceStatus: 'PRESENT',
      leave: casualLeave._id,
      leaveType: 'CASUAL',
      status: 'RESOLVED',
      resolution: { decision: 'PRESENT', reason: 'Worked on shift' }
    });

    const staffBalRes = await request(server, 'GET', `/api/staff/leaves/balance?year=${year}`, staffToken);
    assert.strictEqual(staffBalRes.status, 200, 'GET /api/staff/leaves/balance succeeds');
    assert.strictEqual(staffBalRes.body.data.balances.SICK.annualQuota, 12);
    assert.strictEqual(staffBalRes.body.data.balances.SICK.used, 1.5, 'Sick used = 1 + 0.5 = 1.5');
    assert.strictEqual(staffBalRes.body.data.balances.SICK.available, 10.5, 'Sick available = 10.5');
    assert.strictEqual(staffBalRes.body.data.balances.CASUAL.used, 1, 'Casual used = 2 - 1 conflict PRESENT = 1');
    assert.strictEqual(staffBalRes.body.data.balances.CASUAL.available, 11, 'Casual available = 11');
    assert.strictEqual(staffBalRes.body.data.summary.conflictAdjustedDays, 1);
    console.log('  [PASS] Staff leave balances accurately reflect approved leaves, half-day, and PRESENT conflict resolution');

    // 12. Staff unauthorized to view another employee's balance -> 403
    const otherEmpRes = await request(server, 'GET', `/api/staff/leaves/balance?employeeId=HR0001`, staffToken);
    assert.strictEqual(otherEmpRes.status, 403, 'Staff requesting another employee leave balance rejected with 403');

    // 13. HR authorized to view staff's leave balance via /api/hr/employees/:id/leave-balance
    const hrViewStaffBal = await request(server, 'GET', `/api/hr/employees/${staffEmp._id}/leave-balance?year=${year}`, hrToken);
    assert.strictEqual(hrViewStaffBal.status, 200);
    assert.strictEqual(hrViewStaffBal.body.data.balances.SICK.used, 1.5);
    console.log('  [PASS] HR can query staff leave balance cleanly while staff cross-access is 403');

    // 14. Org-wide leave usage (SICK, CASUAL, MEDICAL, ANNUAL) reflects distinct employees & exact days
    const hrEmp = await Employee.findOne({ email: 'hr.lead@company.com' });
    assert.ok(hrEmp, 'HR auto-created Employee profile exists');
    await Leave.create({
      employee: staffEmp._id,
      leaveType: 'MEDICAL',
      durationType: 'FULL_DAY',
      totalDays: 2,
      duration: 2,
      startDate: new Date(`${year}-04-12T00:00:00.000Z`),
      endDate: new Date(`${year}-04-13T00:00:00.000Z`),
      reason: 'Hospital procedure',
      status: 'APPROVED'
    });
    await Leave.create({
      employee: hrEmp._id,
      leaveType: 'MEDICAL',
      durationType: 'HALF_DAY',
      halfDaySession: 'AFTERNOON',
      totalDays: 0.5,
      duration: 0.5,
      startDate: new Date(`${year}-04-14T00:00:00.000Z`),
      endDate: new Date(`${year}-04-14T00:00:00.000Z`),
      reason: 'Follow-up checkup',
      status: 'APPROVED'
    });
    await Leave.create({
      employee: staffEmp._id,
      leaveType: 'ANNUAL',
      durationType: 'FULL_DAY',
      totalDays: 3,
      duration: 3,
      startDate: new Date(`${year}-04-20T00:00:00.000Z`),
      endDate: new Date(`${year}-04-22T00:00:00.000Z`),
      reason: 'Annual vacation',
      status: 'APPROVED'
    });

    const hrUsageBalRes = await request(server, 'GET', `/api/hr/leaves/balance?year=${year}`, hrToken);
    assert.strictEqual(hrUsageBalRes.status, 200, 'GET /api/hr/leaves/balance for HR succeeds');
    assert.ok(hrUsageBalRes.body.data.balances.MEDICAL, 'Personal balances keep MEDICAL separate from SICK');
    assert.strictEqual(hrUsageBalRes.body.data.balances.MEDICAL.used, 0.5, 'HR own medical used is 0.5 (not merged into SICK)');
    assert.strictEqual(hrUsageBalRes.body.data.balances.SICK.used, 0, 'HR own sick used remains 0');
    const orgUsage = hrUsageBalRes.body.data.organizationUsage;
    assert.ok(orgUsage && orgUsage.byType, 'organizationUsage returned for HR admin');
    assert.strictEqual(orgUsage.byType.SICK.employeesCount, 1, 'SICK employeesCount = 1');
    assert.strictEqual(orgUsage.byType.SICK.usedDays, 1.5, 'SICK org usedDays = 1.5');
    assert.strictEqual(orgUsage.byType.CASUAL.employeesCount, 1, 'CASUAL employeesCount = 1');
    assert.strictEqual(orgUsage.byType.CASUAL.usedDays, 1, 'CASUAL org usedDays = 1 after PRESENT conflict');
    assert.strictEqual(orgUsage.byType.MEDICAL.employeesCount, 2, 'MEDICAL employeesCount = 2 distinct employees');
    assert.strictEqual(orgUsage.byType.MEDICAL.usedDays, 2.5, 'MEDICAL org usedDays = 2 + 0.5 = 2.5');
    assert.strictEqual(orgUsage.byType.ANNUAL.employeesCount, 1, 'ANNUAL employeesCount = 1');
    assert.strictEqual(orgUsage.byType.ANNUAL.usedDays, 3, 'ANNUAL org usedDays = 3');

    const usageSummaryRes = await request(server, 'GET', `/api/hr/leaves/usage-summary?year=${year}`, hrToken);
    assert.strictEqual(usageSummaryRes.status, 200, 'GET /api/hr/leaves/usage-summary succeeds');
    assert.strictEqual(usageSummaryRes.body.data.leaveTypes.length, 4, 'Usage summary returns all 4 core leave types');
    console.log('  [PASS] MEDICAL separated from SICK and org usage aggregates all 4 leave types accurately');

    // 15. Quick leave request via POST /api/hr/leaves (Paid / Casual Leave alias) & overlap check
    const hrApplyLeave = await request(server, 'POST', '/api/hr/leaves', hrToken, {
      leaveType: 'Paid / Casual Leave',
      startDate: `${year}-05-18`,
      endDate: `${year}-05-19`,
      reason: 'Family travel'
    });
    assert.strictEqual(hrApplyLeave.status, 201, 'HR quick leave application via POST /api/hr/leaves succeeds (201)');
    assert.strictEqual(hrApplyLeave.body.data.leaveType, 'CASUAL', 'Paid / Casual Leave normalizes to CASUAL');
    assert.ok(hrApplyLeave.body.data.leaveBalances, 'Returns updated leaveBalances in response');
    assert.strictEqual(hrApplyLeave.body.data.leaveBalances.balances.CASUAL.pending, 2, 'Pending days updated cleanly');

    // Overlapping leave rejected with 409
    const hrOverlapLeave = await request(server, 'POST', '/api/hr/leaves', hrToken, {
      leaveType: 'Sick Leave',
      startDate: `${year}-05-18`,
      endDate: `${year}-05-18`,
      reason: 'Overlap test'
    });
    assert.strictEqual(hrOverlapLeave.status, 409, 'Overlapping leave rejected with 409 Conflict');
    console.log('  [PASS] Quick leave creation returns leave + updated balances and enforces 409 overlap rule');

    // Validation check (missing reason -> 422)
    const badLeave = await request(server, 'POST', '/api/hr/leaves', hrToken, {
      leaveType: 'Sick Leave',
      startDate: `${year}-06-10`,
      endDate: `${year}-06-10`,
      reason: ''
    });
    assert.strictEqual(badLeave.status, 422, 'Missing reason rejected with 422');
    console.log('  [PASS] Leave validation rejects missing reason cleanly');

    console.log('\n================================================================');
    console.log('   ALL DASHBOARD SHIFT & LEAVE BALANCE TESTS PASSED (100%)     ');
    console.log('================================================================\n');
  } finally {
    await new Promise((resolve) => server.close(resolve));
    await mongoose.disconnect();
  }
}

main().catch((err) => {
  console.error('Verification failed:', err);
  process.exit(1);
});
