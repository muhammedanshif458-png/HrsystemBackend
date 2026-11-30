process.env.NODE_ENV = 'test';
process.env.JWT_SECRET = 'dedicated-staff-attendance-secret-at-least-32-chars';
process.env.JWT_REFRESH_SECRET = 'dedicated-staff-attendance-refresh-secret-at-least-32';

const assert = require('assert');
const http = require('http');
const mongoose = require('mongoose');
const { app } = require('../server');
const { connectTestDatabase } = require('./testDatabase');
const User = require('../models/User');
const Employee = require('../models/Employee');
const AttendanceRequest = require('../models/AttendanceRequest');
const { generateAccessToken } = require('../utils/jwt');

const request = (server, method, path, body, token) => new Promise((resolve, reject) => {
  const payload = body ? Buffer.from(JSON.stringify(body)) : null;
  const req = http.request({
    hostname: '127.0.0.1',
    port: server.address().port,
    method,
    path,
    headers: {
      ...(payload ? { 'Content-Type': 'application/json', 'Content-Length': payload.length } : {}),
      ...(token ? { Authorization: `Bearer ${token}` } : {})
    }
  }, res => {
    let data = '';
    res.on('data', chunk => { data += chunk; });
    res.on('end', () => {
      let parsedBody = {};
      try {
        parsedBody = data ? JSON.parse(data) : {};
      } catch (e) {
        parsedBody = { raw: data };
      }
      resolve({ status: res.statusCode, body: parsedBody });
    });
  });
  req.on('error', reject);
  if (payload) req.write(payload);
  req.end();
});

async function runTestSuite() {
  console.log('================================================================');
  console.log('   ATTENDANCE CORRECTION & REGULARISATION ENDPOINTS TEST SUITE   ');
  console.log('================================================================\n');

  await connectTestDatabase();

  const server = http.createServer(app);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));

  try {
    // 1. Create HR user
    const hrUser = await User.create({
      email: 'hr_test_req@lysoftware.com',
      password: 'password123',
      firstName: 'HR',
      lastName: 'Admin',
      name: 'HR Admin',
      role: 'HR'
    });
    const hrToken = generateAccessToken(hrUser);

    // 2. Create Staff user + employee
    const staffUser = await User.create({
      email: 'staff_req@lysoftware.com',
      password: 'password123',
      firstName: 'John',
      lastName: 'Staff',
      name: 'John Staff',
      role: 'STAFF'
    });
    const staffEmployee = await Employee.create({
      user: staffUser._id,
      firstName: 'John',
      lastName: 'Staff',
      name: 'John Staff',
      email: 'staff_req@lysoftware.com',
      employeeId: 'EMP_REQ_01',
      department: 'Tech',
      designation: 'Software Engineer',
      status: 'ACTIVE'
    });
    const staffToken = generateAccessToken(staffUser);

    // TEST 1: Staff submits attendance correction request
    console.log('Test 1: Staff submits attendance correction request');
    const corrRes = await request(server, 'POST', '/api/staff/attendance/requests', {
      requestType: 'CORRECTION',
      date: '2026-11-25',
      checkInTime: '09:30',
      checkOutTime: '18:30',
      reason: 'Forgot to swipe out at end of shift'
    }, staffToken);

    assert.strictEqual(corrRes.status, 201, `Expected 201 Created, got ${corrRes.status}`);
    assert.strictEqual(corrRes.body.success, true);
    assert.strictEqual(corrRes.body.data.requestType, 'CORRECTION');
    assert.strictEqual(corrRes.body.data.status, 'PENDING');
    console.log('✓ Staff attendance correction submitted successfully.\n');

    // TEST 2: Staff submits attendance regularisation request
    console.log('Test 2: Staff submits attendance regularisation request');
    const regRes = await request(server, 'POST', '/api/staff/attendance/requests', {
      requestType: 'REGULARISATION',
      date: '2026-11-26',
      reason: 'Biometric device offline during arrival'
    }, staffToken);

    assert.strictEqual(regRes.status, 201, `Expected 201 Created, got ${regRes.status}`);
    assert.strictEqual(regRes.body.data.requestType, 'REGULARISATION');
    assert.strictEqual(regRes.body.data.status, 'PENDING');
    console.log('✓ Staff attendance regularisation submitted successfully.\n');

    // TEST 3: Staff retrieves their requests
    console.log('Test 3: Staff retrieves own requests');
    const staffGetRes = await request(server, 'GET', '/api/staff/attendance/requests', null, staffToken);
    assert.strictEqual(staffGetRes.status, 200);
    assert.strictEqual(staffGetRes.body.data.length, 2);
    console.log('✓ Staff retrieved 2 attendance requests.\n');

    // TEST 4: Admin retrieves all pending attendance requests
    console.log('Test 4: Admin retrieves pending attendance requests');
    const adminGetRes = await request(server, 'GET', '/api/hr/attendance/requests?status=PENDING', null, hrToken);
    if (adminGetRes.status !== 200) {
      console.error('Admin GET failed with body:', JSON.stringify(adminGetRes.body));
    }
    assert.strictEqual(adminGetRes.status, 200);
    assert.strictEqual(adminGetRes.body.success, true);
    assert.strictEqual(adminGetRes.body.data.length, 2);
    assert.strictEqual(adminGetRes.body.data[0].employee.name, 'John Staff');
    console.log('✓ Admin retrieved pending attendance requests with employee data.\n');

    // TEST 5: Admin approves correction request
    console.log('Test 5: Admin approves attendance correction');
    const corrId = corrRes.body.data._id;
    const approveRes = await request(server, 'PUT', `/api/hr/attendance/requests/${corrId}/approve`, null, hrToken);
    assert.strictEqual(approveRes.status, 200);
    assert.strictEqual(approveRes.body.data.status, 'APPROVED');
    console.log('✓ Admin approved correction request.\n');

    // TEST 6: Admin rejects regularisation request
    console.log('Test 6: Admin rejects attendance regularisation');
    const regId = regRes.body.data._id;
    const rejectRes = await request(server, 'PUT', `/api/hr/attendance/requests/${regId}/reject`, {
      reason: 'No supervisor approval email provided'
    }, hrToken);
    assert.strictEqual(rejectRes.status, 200);
    assert.strictEqual(rejectRes.body.data.status, 'REJECTED');
    assert.strictEqual(rejectRes.body.data.rejectionReason, 'No supervisor approval email provided');
    console.log('✓ Admin rejected regularisation request.\n');

    console.log('================================================================');
    console.log('   ALL ATTENDANCE CORRECTION & REGULARISATION TESTS PASSED!     ');
    console.log('================================================================\n');
  } finally {
    server.close();
    await mongoose.disconnect();
  }
}

runTestSuite().catch(err => {
  console.error('Test Suite Failed:', err);
  process.exit(1);
});
