'use client';

import PageLayout from '@/components/shared/PageLayout';
import TimetableV2Workspace from '@/components/timetable-v2/TimetableV2Workspace';

export default function AdminTimetableGenerationV2Page() {
  return (
    <PageLayout role="admin">
      <TimetableV2Workspace />
    </PageLayout>
  );
}
