import 'server-only';
import { NextResponse } from 'next/server';
import { getSessionIdentity } from '@/lib/auth';
import { collection, COL } from '@/lib/mongo';
import { unauth, badRequest } from '@/lib/route-helpers';
import type { NotificationPreferences, UserSettings } from '@/lib/types';

const DEFAULT_NOTIFICATIONS: NotificationPreferences = {
  push: true,
  emailDigest: false,
  messageAlerts: true,
  eventReminders: true,
};

const DEFAULT_PROFILE = { phone: '', bio: '' };

function normalize(value: Partial<UserSettings> | null) {
  return {
    notifications: {
      ...DEFAULT_NOTIFICATIONS,
      ...(value?.notifications ?? {}),
    },
    profile: {
      ...DEFAULT_PROFILE,
      ...(value?.profile ?? {}),
    },
  };
}

export async function GET() {
  const identity = await getSessionIdentity();
  if (!identity) return unauth();

  const saved = await collection<UserSettings>(COL.userSettings).findOne({ userId: identity.userId });
  return NextResponse.json(normalize(saved));
}

export async function PUT(request: Request) {
  const identity = await getSessionIdentity();
  if (!identity) return unauth();

  const body = (await request.json().catch(() => null)) as {
    notifications?: Partial<NotificationPreferences>;
    profile?: { phone?: unknown; bio?: unknown };
  } | null;
  if (!body || typeof body !== 'object') return badRequest('Invalid settings payload');

  const prefs: Partial<NotificationPreferences> = {};
  if (body.notifications !== undefined) {
    if (typeof body.notifications !== 'object' || body.notifications === null) {
      return badRequest('Notification preferences must be an object');
    }
    for (const key of Object.keys(DEFAULT_NOTIFICATIONS) as (keyof NotificationPreferences)[]) {
      const value = body.notifications[key];
      if (value === undefined) continue;
      if (typeof value !== 'boolean') return badRequest(`Notification preference "${key}" must be true or false`);
      prefs[key] = value;
    }
  }

  const profile: { phone?: string; bio?: string } = {};
  if (body.profile !== undefined) {
    if (typeof body.profile !== 'object' || body.profile === null) return badRequest('Profile settings must be an object');
    if (body.profile.phone !== undefined) {
      if (typeof body.profile.phone !== 'string') return badRequest('Phone must be text');
      profile.phone = body.profile.phone.trim().slice(0, 40);
    }
    if (body.profile.bio !== undefined) {
      if (typeof body.profile.bio !== 'string') return badRequest('Bio must be text');
      profile.bio = body.profile.bio.trim().slice(0, 500);
    }
  }

  const settings = collection<UserSettings>(COL.userSettings);
  const existing = await settings.findOne({ userId: identity.userId });

  if (!existing) {
    const doc: UserSettings = {
      userId: identity.userId,
      email: identity.email,
      notifications: { ...DEFAULT_NOTIFICATIONS, ...prefs },
      profile: { ...DEFAULT_PROFILE, ...profile },
      updated_at: Date.now(),
    };
    await settings.insertOne(doc);
    return NextResponse.json(normalize(doc));
  }

  const update: Record<string, unknown> = { updated_at: Date.now() };
  for (const [key, value] of Object.entries(prefs)) update[`notifications.${key}`] = value;
  for (const [key, value] of Object.entries(profile)) update[`profile.${key}`] = value;
  await settings.updateOne({ userId: identity.userId }, { $set: update });

  const saved = await settings.findOne({ userId: identity.userId });
  return NextResponse.json(normalize(saved));
}
