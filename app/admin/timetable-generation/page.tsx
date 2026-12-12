'use client';

import PageLayout from '@/components/shared/PageLayout';
import AdminTimetableGenerationSection from '@/components/admin/AdminTimetableGenerationSection';

export default function AdminTimetableGenerationPage() {
  return (
    <PageLayout role="admin">
      <AdminTimetableGenerationSection />
    </PageLayout>
  );
}
