# Daily Update Review & Feedback API

All routes need `Authorization: Bearer <accessToken>`. Responses use the usual
`{ success, message, data }` shape.

## Staff Dashboard (role STAFF, own updates only)

| # | Method | Endpoint | Body | Purpose |
|---|--------|----------|------|---------|
| 1 | GET | `/api/staff/daily-updates` | — | Own updates, with review status, HR comments and unread count |
| 2 | GET | `/api/staff/daily-updates?reviewStatus=REVIEWED` | — | Filter: `PENDING` or `REVIEWED` (any case) |
| 3 | GET | `/api/staff/daily-updates/:id` | — | Get one update (with comments) |
| 4 | GET | `/api/staff/daily-updates/:id/comments` | — | See HR comments (and own replies) |
| 5 | POST | `/api/staff/daily-updates/:id/comments` | `{ "text": "Okay", "parentId": "<commentId>" }` | Reply to HR (only after HR has commented; `parentId` optional) |
| 6 | PUT | `/api/staff/daily-updates/:id/comments/:commentId` | `{ "text": "..." }` | Edit your own reply |
| 7 | DELETE | `/api/staff/daily-updates/:id/comments/:commentId` | — | Delete your own reply |
| 8 | POST | `/api/staff/daily-updates/:id/feedback/seen` | — | Clear the unread badge for that update |
| 9 | GET | `/api/staff/daily-updates/feedback/unread-count` | — | Current unread HR feedback count |
| 10 | GET | `/api/staff/daily-updates/feedback/summary` | — | Dashboard counters |

## HR Dashboard (role HR or SUPER_ADMIN)

| Method | Endpoint | Body | Purpose |
|--------|----------|------|---------|
| GET | `/api/hr/daily-updates?reviewStatus=PENDING` | — | List (also `commentCount`, `unreadFeedbackCount`, `reviewStatus`) |
| GET | `/api/hr/daily-updates/:id` | — | One update with all comments |
| GET | `/api/hr/daily-updates/:id/comments` | — | Comment thread |
| POST | `/api/hr/daily-updates/:id/comments` | `{ "text": "...", "parentId": "<commentId>" }` | Comment. Marks the update `REVIEWED` |
| PUT | `/api/hr/daily-updates/:id/comments/:commentId` | `{ "text": "..." }` | Edit own comment |
| DELETE | `/api/hr/daily-updates/:id/comments/:commentId` | — | Delete own comment (Super Admin: any HR comment) |
| PATCH | `/api/hr/daily-updates/:id/review` | `{ "status": "REVIEWED" }` | Set `PENDING` / `REVIEWED` without commenting |

## Fields added to every daily update

```json
{
  "reviewStatus": "REVIEWED",
  "reviewedAt": "2026-12-01T10:15:00.000Z",
  "reviewedBy": "<userId>",
  "commentCount": 2,
  "hrCommentCount": 1,
  "unreadFeedbackCount": 1,
  "canReply": true,
  "lastFeedbackAt": "2026-12-01T10:15:00.000Z",
  "comments": [
    {
      "id": "<commentId>", "dailyUpdateId": "<updateId>", "parentId": null,
      "text": "Good work", "authorId": "<userId>", "authorName": "Hana HR",
      "authorRole": "HR", "isFromHR": true, "isEdited": false,
      "createdAt": "...", "updatedAt": "..."
    }
  ]
}
```

`comments` is included on staff lists and on single-update responses; HR lists
return counts only.

## Summary (`GET /api/staff/daily-updates/feedback/summary`)

```json
{ "total": 12, "pending": 3, "reviewed": 9, "newFeedback": 2,
  "totalUpdates": 12, "unreadFeedback": 2, "updatesWithUnreadFeedback": 1,
  "lastFeedbackAt": "2026-12-01T10:15:00.000Z" }
```

`GET /api/staff/daily-updates/feedback/unread-count` returns
`{ "unreadFeedbackCount": 2 }`. Opening feedback can clear that update's
unread HR comments with `POST /api/staff/daily-updates/:id/feedback/seen`.

## Rules

- Staff only see and change their own updates (others → 403).
- Staff can reply only after at least one HR comment exists on the update (403 otherwise).
- Staff can edit/delete only their own replies; HR comments are read-only for staff.
- Unread = HR comments created after the staff member last called `feedback/seen` on that update.
- Deleted comments remain in conversations as redacted tombstones (`This message was deleted`) with `isDeleted: true`; original text is never returned.
- Errors: 403 forbidden, 404 not found, 422 empty/too long text (max 2000) or invalid `reviewStatus`.

Test: `npm run test:daily-feedback` (needs local MongoDB on 127.0.0.1:27017).
