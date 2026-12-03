/**
 * End-to-end check of daily-update review, HR comments, staff replies and the
 * unread feedback badge, against a unique local MongoDB database.
 *
 * Usage:
 *   node scripts/verifyDailyUpdateFeedback.js
 * The dedicated database is never dropped or reset by this script.
 */
process.env.NODE_ENV = 'test';
const URI = process.env.E2E_MONGODB_URI || `mongodb://127.0.0.1:27017/hr_management_feedback_${Date.now()}_e2e`;
const parsed = new URL(URI);
if (!['127.0.0.1', 'localhost'].includes(parsed.hostname) || !parsed.pathname.endsWith('_e2e')) {
  throw new Error('Refusing to run: database must be local and end with "_e2e".');
}
process.env.MONGODB_URI = URI;

const http = require('http');
const mongoose = require('mongoose');
const User = require('../models/User');
const Employee = require('../models/Employee');

let passed = 0;
let failed = 0;
const check = (name, cond, detail = '') => {
  if (cond) { passed++; console.log(`  [PASS] ${name}`); } else { failed++; console.log(`  [FAIL] ${name} ${detail}`); }
};

(async () => {
  await mongoose.connect(URI);
  await new User({ firstName: 'Hana', lastName: 'HR', email: 'hana.hr@gmail.com', password: 'HrPass2026', role: 'HR' }).save();
  await mongoose.disconnect();

  const { connectDB } = require('../config/db');
  await connectDB(URI);
  const { app } = require('../server');
  const server = app.listen(0);
  const port = server.address().port;

  const call = (method, url, body, token) => new Promise((resolve) => {
    const headers = { 'content-type': 'application/json' };
    if (token) headers.authorization = `Bearer ${token}`;
    const req = http.request({ port, path: url, method, headers }, (res) => {
      let data = '';
      res.on('data', (c) => { data += c; });
      res.on('end', () => {
        let json = null;
        try { json = JSON.parse(data); } catch (_) { /* ignore */ }
        resolve({ code: res.statusCode, body: json });
      });
    });
    req.end(body ? JSON.stringify(body) : undefined);
  });
  const msg = (r) => `(${r.code} ${r.body?.message || ''})`;
  const login = async (email, password) => (await call('POST', '/api/auth/login', { email, password })).body?.data?.accessToken;

  const hr = await login('hana.hr@gmail.com', 'HrPass2026');
  for (const [name, email] of [['Ravi Kumar', 'ravi.k@gmail.com'], ['Priya S', 'priya.s@gmail.com']]) {
    await call('POST', '/api/hr/employees', { fullName: name, email, password: 'Staff2026', department: 'Tech', designation: 'Dev' }, hr);
  }
  const ravi = await login('ravi.k@gmail.com', 'Staff2026');
  const priya = await login('priya.s@gmail.com', 'Staff2026');
  check('HR and two staff logged in', hr && ravi && priya);

  let r = await call('POST', '/api/staff/daily-updates', { title: 'Mon', updateText: 'Built login page' }, ravi);
  const u1 = r.body?.data?.id;
  r = await call('POST', '/api/staff/daily-updates', { title: 'Tue', updateText: 'Built attendance page' }, ravi);
  const u2 = r.body?.data?.id;
  check('Staff submitted two updates', u1 && u2);

  console.log('\n--- 1/2. Staff list with review status, comments, unread; filter ---');
  r = await call('GET', '/api/staff/daily-updates', null, ravi);
  const first = r.body?.data?.find((x) => x.id === u1);
  check('1. list returns reviewStatus PENDING, comments [], unreadFeedbackCount 0, canReply false',
    r.code === 200 && first?.reviewStatus === 'PENDING' && Array.isArray(first?.comments) && first.unreadFeedbackCount === 0 && first.canReply === false, msg(r));

  console.log('\n--- 5. Staff cannot reply before HR comments ---');
  r = await call('POST', `/api/staff/daily-updates/${u1}/comments`, { text: 'Hello?' }, ravi);
  check('5. reply before HR comment -> 403', r.code === 403, msg(r));

  console.log('\n--- HR comments (auto-review) ---');
  r = await call('POST', `/api/hr/daily-updates/${u1}/comments`, { text: 'Good work, add tests too.' }, hr);
  const hrComment = r.body?.data?.id;
  check('HR comment -> 201', r.code === 201 && r.body.data.isFromHR === true, msg(r));
  r = await call('POST', `/api/hr/daily-updates/${u1}/comments`, { text: '' }, hr);
  check('HR empty comment -> 422', r.code === 422, msg(r));

  r = await call('GET', '/api/staff/daily-updates', null, ravi);
  const afterHr = r.body?.data?.find((x) => x.id === u1);
  check('1. after HR comment: REVIEWED, 1 comment, unread 1, canReply true',
    afterHr?.reviewStatus === 'REVIEWED' && afterHr.comments.length === 1 && afterHr.unreadFeedbackCount === 1 && afterHr.canReply === true,
    JSON.stringify({ s: afterHr?.reviewStatus, c: afterHr?.comments?.length, u: afterHr?.unreadFeedbackCount }));

  r = await call('GET', '/api/staff/daily-updates?reviewStatus=REVIEWED', null, ravi);
  check('2. ?reviewStatus=REVIEWED returns only the reviewed update', r.body?.data?.length === 1 && r.body.data[0].id === u1, msg(r));
  r = await call('GET', '/api/staff/daily-updates?reviewStatus=pending', null, ravi);
  check('2. ?reviewStatus=pending (any case) returns only the pending update', r.body?.data?.length === 1 && r.body.data[0].id === u2, msg(r));
  r = await call('GET', '/api/staff/daily-updates?reviewStatus=DONE', null, ravi);
  check('2. invalid reviewStatus -> 422', r.code === 422, msg(r));

  console.log('\n--- 3/4. Get one update, see HR comments ---');
  r = await call('GET', `/api/staff/daily-updates/${u1}`, null, ravi);
  check('3. get one includes comments and review status', r.code === 200 && r.body.data.comments?.length === 1 && r.body.data.reviewStatus === 'REVIEWED', msg(r));
  r = await call('GET', `/api/staff/daily-updates/${u1}/comments`, null, ravi);
  check('4. comments list shows HR comment', r.code === 200 && r.body.data[0]?.text === 'Good work, add tests too.', msg(r));
  r = await call('GET', `/api/staff/daily-updates/${u1}/comments`, null, priya);
  check('4. another staff member cannot read these comments -> 403', r.code === 403, msg(r));

  console.log('\n--- 5/6/7. Staff reply, edit, delete ---');
  r = await call('POST', `/api/staff/daily-updates/${u1}/comments`, { text: 'Okay', parentId: hrComment }, ravi);
  const reply = r.body?.data?.id;
  check('5. reply with parentId -> 201', r.code === 201 && r.body.data.parentId === hrComment && r.body.data.authorRole === 'STAFF', msg(r));
  r = await call('POST', `/api/hr/daily-updates/${u1}/comments`, { text: 'Thanks for clarifying.', parentId: reply }, hr);
  const hrReply = r.body?.data?.id;
  check('HR replies to staff response and persists sender role', r.code === 201 && r.body.data.authorRole === 'HR' && r.body.data.parentId === reply, msg(r));
  r = await call('PUT', `/api/hr/daily-updates/${u1}/comments/${hrReply}`, { text: 'Thanks for clarifying; noted.' }, hr);
  check('HR can edit own comment', r.code === 200 && r.body.data.text === 'Thanks for clarifying; noted.' && r.body.data.isEdited, msg(r));
  r = await call('GET', `/api/staff/daily-updates/${u1}/comments`, null, ravi);
  check('refreshed conversation retains persisted HR comment, staff reply and HR reply', r.code === 200 && r.body.data.some((c) => c.id === hrReply && c.parentId === reply && c.text === 'Thanks for clarifying; noted.') && r.body.data.some((c) => c.id === reply && c.parentId === hrComment), msg(r));
  r = await call('POST', `/api/staff/daily-updates/${u1}/comments`, { text: 'x', parentId: '6b0000000000000000000000' }, ravi);
  check('5. reply to unknown parent -> 404', r.code === 404, msg(r));
  r = await call('POST', `/api/staff/daily-updates/${u1}/comments`, { text: 'sneaky' }, priya);
  check("5. other staff cannot reply on someone else's update -> 403", r.code === 403, msg(r));

  r = await call('PUT', `/api/staff/daily-updates/${u1}/comments/${reply}`, { text: 'Okay, will add tests' }, ravi);
  check('6. edit own reply -> 200, marked edited', r.code === 200 && r.body.data.text === 'Okay, will add tests' && r.body.data.isEdited === true, msg(r));
  r = await call('PUT', `/api/staff/daily-updates/${u1}/comments/${hrComment}`, { text: 'hacked' }, ravi);
  check("6. staff cannot edit HR's comment -> 403", r.code === 403, msg(r));
  r = await call('DELETE', `/api/staff/daily-updates/${u1}/comments/${hrComment}`, null, ravi);
  check("7. staff cannot delete HR's comment -> 403", r.code === 403, msg(r));

  console.log('\n--- 9. Summary before seen ---');
  r = await call('GET', '/api/staff/daily-updates/feedback/summary', null, ravi);
  check('9. summary: total 2, pending 1, reviewed 1, new feedback 2',
    r.code === 200 && r.body.data.total === 2 && r.body.data.newFeedback === 2 && r.body.data.totalUpdates === 2 && r.body.data.pending === 1 && r.body.data.reviewed === 1 && r.body.data.unreadFeedback === 2,
    JSON.stringify(r.body?.data));
  r = await call('GET', '/api/staff/daily-updates/feedback/unread-count', null, ravi);
  check('dedicated unread count endpoint returns 2', r.code === 200 && r.body.data.unreadFeedbackCount === 2, msg(r));

  console.log('\n--- 8. Mark feedback seen ---');
  r = await call('POST', `/api/staff/daily-updates/${u1}/feedback/seen`, null, ravi);
  check('8. feedback/seen -> 200', r.code === 200 && r.body.data.unreadFeedbackCount === 0, msg(r));
  r = await call('GET', '/api/staff/daily-updates/feedback/summary', null, ravi);
  check('9. summary unread back to 0 after seen', r.body?.data?.unreadFeedback === 0, JSON.stringify(r.body?.data));
  await new Promise((res) => setTimeout(res, 20));
  await call('POST', `/api/hr/daily-updates/${u1}/comments`, { text: 'One more thing.' }, hr);
  r = await call('GET', '/api/staff/daily-updates/feedback/summary', null, ravi);
  check('9. a new HR comment after seen makes unread 1 again', r.body?.data?.unreadFeedback === 1, JSON.stringify(r.body?.data));
  r = await call('GET', `/api/hr/daily-updates/${u1}/comments`, null, hr);
  const removableHrComment = r.body?.data?.find((c) => c.text === 'One more thing.');
  r = await call('DELETE', `/api/hr/daily-updates/${u1}/comments/${removableHrComment?.id}`, null, hr);
  check('HR can delete own comment', r.code === 200 && r.body.data.deleted === true, msg(r));
  r = await call('GET', '/api/staff/daily-updates/feedback/unread-count', null, ravi);
  check('deleted HR feedback no longer contributes to unread count', r.code === 200 && r.body.data.unreadFeedbackCount === 0, msg(r));

  r = await call('DELETE', `/api/staff/daily-updates/${u1}/comments/${reply}`, null, ravi);
  check('7. delete own reply -> 200', r.code === 200, msg(r));
  r = await call('DELETE', `/api/staff/daily-updates/${u1}/comments/${reply}`, null, priya);
  check('7. another staff member cannot delete the reply -> 403', r.code === 403, msg(r));
  r = await call('GET', `/api/staff/daily-updates/${u1}/comments`, null, ravi);
  check('7. deleted reply remains as a redacted tombstone', r.code === 200 && r.body?.data?.some((c) => c.id === reply && c.isDeleted === true && c.text === 'This message was deleted'), msg(r));
  r = await call('GET', `/api/hr/daily-updates/${u1}/comments`, null, hr);
  check('7. HR sees deleted reply tombstone after refresh', r.code === 200 && r.body?.data?.some((c) => c.id === reply && c.isDeleted === true && c.text === 'This message was deleted'), msg(r));

  console.log('\n--- HR side ---');
  r = await call('GET', '/api/hr/daily-updates?reviewStatus=PENDING', null, hr);
  check('HR list ?reviewStatus=PENDING', r.code === 200 && r.body.data.length === 1 && r.body.data[0].id === u2, msg(r));
  r = await call('GET', '/api/hr/daily-updates', null, hr);
  const hrRow = r.body?.data?.find((x) => x.id === u1);
  check('HR list shows commentCount and reviewStatus', hrRow?.reviewStatus === 'REVIEWED' && hrRow.commentCount === 2, JSON.stringify({ s: hrRow?.reviewStatus, c: hrRow?.commentCount }));
  r = await call('GET', `/api/hr/daily-updates/${u1}`, null, hr);
  check('HR can fetch a single update with feedback metadata', r.code === 200 && r.body.data.id === u1 && r.body.data.commentCount === 2, msg(r));
  r = await call('PATCH', `/api/hr/daily-updates/${u2}/review`, { status: 'REVIEWED' }, hr);
  check('HR mark reviewed without comment -> 200', r.code === 200 && r.body.data.reviewStatus === 'REVIEWED', msg(r));
  r = await call('PATCH', `/api/hr/daily-updates/${u2}/review`, { status: 'maybe' }, hr);
  check('HR invalid review status -> 422', r.code === 422, msg(r));
  r = await call('GET', `/api/hr/daily-updates/${u1}/comments`, null, hr);
  check('HR sees full persisted thread including the deleted reply tombstone', r.code === 200 && r.body.data.length === 4 && r.body.data.some((c) => c.id === reply && c.isDeleted === true), msg(r));
  r = await call('POST', `/api/hr/daily-updates/${u1}/comments`, { text: 'x' }, ravi);
  check('Staff cannot use HR comment endpoint -> 403', r.code === 403, msg(r));

  server.close();
  await mongoose.disconnect();
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch(async (err) => {
  console.error('Crashed:', err);
  await mongoose.disconnect().catch(() => {});
  process.exit(1);
});
