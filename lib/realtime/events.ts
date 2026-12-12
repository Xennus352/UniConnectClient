// Names of realtime events shared by the server (emit) and the client
// (subscribe). Keep both sides importing from here so a typo can never silently
// drop events.

export const RT = {
  // Chat
  messageNew: 'message:new',
  messageUpdated: 'message:updated',
  messageDeleted: 'message:deleted',
  messageRead: 'message:read',
  conversationNew: 'conversation:new',
  conversationUpdated: 'conversation:updated',
  conversationDeleted: 'conversation:deleted',
  typing: 'typing',

  // Notifications
  notificationNew: 'notification:new',
  notificationRead: 'notification:read',
  notificationsAllRead: 'notification:all-read',

  // Social feed / activity / events
  postNew: 'post:new',
  postUpdated: 'post:updated',
  postDeleted: 'post:deleted',
  postLiked: 'post:liked',
  postCommented: 'post:commented',
  postShared: 'post:shared',
  commentNew: 'comment:new',
  commentUpdated: 'comment:updated',
  commentDeleted: 'comment:deleted',
  activityNew: 'activity:new',
  activityUpdated: 'activity:updated',
  activityDeleted: 'activity:deleted',
  activityLiked: 'activity:liked',
  activityShared: 'activity:shared',
  eventNew: 'event:new',
  eventUpdated: 'event:updated',
  eventDeleted: 'event:deleted',
  eventRegistered: 'event:registered',

  // Exam results
  examResultNew: 'exam-result:new',
  examResultBatch: 'exam-result:batch',

  // Presence
  presenceUpdate: 'presence:update',
  presenceSync: 'presence:sync',

  // Timetable (payload `type` reuses TIMETABLE_REALTIME_EVENTS values)
  timetableEvent: 'timetable:event',
} as const;

export type RealtimeEvent = (typeof RT)[keyof typeof RT];
