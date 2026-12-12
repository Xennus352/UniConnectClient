'use client';

import { useCallback, useEffect, useState } from 'react';
import { toast } from 'sonner';
import { apiFetch } from './api';
import type { NotificationPreferences } from '@/lib/types';

export interface SavedSettings {
  notifications: NotificationPreferences;
  profile: { phone: string; bio: string };
}

const DEFAULTS: SavedSettings = {
  notifications: { push: true, emailDigest: false, messageAlerts: true, eventReminders: true },
  profile: { phone: '', bio: '' },
};

/**
 * Per-user settings shared by every role's Settings page.
 *
 * `settings` is the editable copy rendered by the form; `saved` is the last
 * server-confirmed copy, so Cancel can restore it without another request.
 */
export function useUserSettings() {
  const [settings, setSettings] = useState<SavedSettings>(DEFAULTS);
  const [saved, setSaved] = useState<SavedSettings>(DEFAULTS);
  const [loading, setLoading] = useState(true);
  const [savingProfile, setSavingProfile] = useState(false);
  const [savingNotifications, setSavingNotifications] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const data = await apiFetch<SavedSettings>('/api/settings');
      setSettings(data);
      setSaved(data);
    } catch {
      toast.error('Could not load your saved settings');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- load saved settings on mount
    void load();
  }, [load]);

  const setProfileField = useCallback((key: 'phone' | 'bio', value: string) => {
    setSettings((prev) => ({ ...prev, profile: { ...prev.profile, [key]: value } }));
  }, []);

  const setNotification = useCallback((key: keyof NotificationPreferences, value: boolean) => {
    setSettings((prev) => ({ ...prev, notifications: { ...prev.notifications, [key]: value } }));
  }, []);

  const cancelProfile = useCallback(() => {
    setSettings((prev) => ({ ...prev, profile: saved.profile }));
  }, [saved.profile]);

  const saveProfile = useCallback(async () => {
    if (savingProfile) return;
    setSavingProfile(true);
    try {
      const data = await apiFetch<SavedSettings>('/api/settings', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ profile: settings.profile }),
      });
      setSettings(data);
      setSaved(data);
      toast.success('Profile settings saved');
    } catch (e) {
      toast.error(e instanceof Error ? e.message : 'Could not save your profile settings');
    } finally {
      setSavingProfile(false);
    }
  }, [savingProfile, settings.profile]);

  const saveNotifications = useCallback(async () => {
    if (savingNotifications) return;
    setSavingNotifications(true);
    try {
      const data = await apiFetch<SavedSettings>('/api/settings', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ notifications: settings.notifications }),
      });
      setSettings(data);
      setSaved(data);
      toast.success('Notification preferences saved');
    } catch (e) {
      toast.error(e instanceof Error ? e.message : 'Could not save notification preferences');
    } finally {
      setSavingNotifications(false);
    }
  }, [savingNotifications, settings.notifications]);

  return {
    settings,
    saved,
    loading,
    savingProfile,
    savingNotifications,
    setProfileField,
    setNotification,
    cancelProfile,
    saveProfile,
    saveNotifications,
  };
}
