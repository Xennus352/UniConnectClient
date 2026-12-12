// Canonical row shapes for the social/communication domain.
//
// These mirror the old Supabase table rows exactly (snake_case columns, bigint
// unix-ms timestamps) so the UI keeps reading the same field names. Documents
// in MongoDB carry both `_id` and `id` (same uuid string).

export type Post = {
  _id?: string;
  id: string;
  author_email: string;
  author_name: string;
  author_initials: string;
  author_role: string;
  content: string;
  image: string | null;
  video_url: string | null;
  tags: { label?: string; color?: string; emoji?: string }[];
  status: string;
  ai_flags: string | null;
  moderation_note: string | null;
  created_at: number;
  updated_at: number;
  likes_count: number;
  comments_count: number;
  shares_count: number;
  item_status: string | null;
  item_location: string | null;
};

export type PostComment = {
  _id?: string;
  id: string;
  post_id: string;
  author_email: string;
  author_name: string;
  author_initials: string;
  content: string;
  created_at: number;
  updated_at: number;
  deleted_at: number | null;
};

export type ParticipantMeta = {
  _id?: string;
  email: string;
  name: string;
  initials: string;
};

export type Conversation = {
  _id?: string;
  id: string;
  participant_ids: string[];
  status: string;
  requested_by: string | null;
  blocked_by: string | null;
  participant_meta: ParticipantMeta[] | null;
  preview: string | null;
  unread_map: Record<string, number>;
  hidden_map: Record<string, number>;
  created_at: number;
  last_message_at: number;
};

export type ChatAttachment = {
  _id?: string;
  name: string;
  size: number;
  mime: string;
  path: string;
};

export type SharedPostAttachment = {
  _id?: string;
  kind: 'post';
  post: {
    id: string;
    content: string;
    author_name: string;
    image: string | null;
    created_at: number;
    tags: unknown;
    activity?: boolean;
  };
};

export type ChatMessage = {
  _id?: string;
  id: string;
  conversation_id: string;
  sender_email: string;
  sender_name: string;
  content: string;
  attachments?: (ChatAttachment | SharedPostAttachment)[];
  mentions?: string[];
  is_read: boolean;
  edited_at?: number;
  is_deleted?: boolean;
  created_at: number;
};

export type Notification = {
  _id?: string;
  id: string;
  recipient_email: string | null;
  recipient_role: string | null;
  type: string;
  message: string;
  read: boolean;
  post_id?: string | null;
  conversation_id?: string | null;
  activity_id?: string | null;
  actor_email?: string | null;
  actor_name?: string | null;
  created_at: number;
};

export type Activity = {
  _id?: string;
  id: string;
  author_email: string;
  author_name: string;
  author_initials: string;
  author_role: string;
  kind: 'video' | 'photo' | 'text';
  caption: string | null;
  media_url: string | null;
  created_at: number;
  likes_count: number;
  comments_count: number;
  shares_count: number;
};

export type ActivityComment = {
  _id?: string;
  id: string;
  activity_id: string;
  author_email: string;
  author_name: string;
  author_initials: string;
  content: string;
  created_at: number;
  updated_at: number;
};

export type EventRow = {
  _id?: string;
  id: string;
  title: string;
  description: string | null;
  location: string | null;
  event_date: number;
  category: string;
  max_attendees: number | null;
  image_url: string | null;
  visibility: 'public' | 'private';
  created_by: string;
  created_by_name: string;
  created_at: number;
};

export type EventRegistration = {
  _id?: string;
  id: string;
  event_id: string;
  user_email: string;
  user_name: string;
  created_at: number;
};

export type ExamResultRow = {
  _id?: string;
  id: string;
  user_id: string | null;
  student_id: string | null;
  recipient_email: string;
  roll_number: string;
  year: string;
  semester: string;
  file_name: string;
  file_url: string;
  storage_path: string;
  student_name: string | null;
  batch_id: string | null;
  created_at: number;
};

export type ExamResultBatchRow = {
  _id?: string;
  id: string;
  exam_type: string;
  semester: string;
  academic_year: string;
  total_files: number;
  status: string;
  created_by: string | null;
  created_at: number;
};

export type FinanceRecordType = 'income' | 'expense';

export type FinanceRecord = {
  _id?: string;
  id: string;
  title: string;
  type: FinanceRecordType;
  category: string;
  amount: number;
  currency: string;
  record_date: number;
  reference: string | null;
  description: string | null;
  created_by: string;
  created_by_name: string;
  created_at: number;
  updated_at: number;
};

export type NotificationPreferences = {
  push: boolean;
  emailDigest: boolean;
  messageAlerts: boolean;
  eventReminders: boolean;
};

export type UserSettings = {
  _id?: string;
  userId: string;
  email: string;
  notifications: NotificationPreferences;
  profile: {
    phone: string;
    bio: string;
  };
  updated_at: number;
};
